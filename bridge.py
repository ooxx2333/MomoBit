"""飞书 ↔ 本机 DSH Agent 双向桥接（长连接模式，无需公网回调）。

工作方式
    飞书用户发消息 → 长连接推送事件 → 本进程把消息交给
    ``dsh headless``（同一个 Agent，同一套工具/技能）→ 结果回复到原会话。

启动
    python bridge.py --self-test        # 只验证：凭证 + 长连接能否建立
    python bridge.py --ask "你好"       # 只验证：本地 agent 调用链路
    python bridge.py                    # 正式常驻

飞书侧必须已开启（开放平台 → 应用 → 事件与回调）：
    * 订阅方式：使用长连接接收事件
    * 事件：接收消息 im.message.receive_v1
    * 权限：im:message（接收并发送单聊/群聊消息）、im:message:send_as_bot
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import random
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import lark_oapi as lark  # noqa: E402
from lark_oapi.api.im.v1 import P2ImMessageReceiveV1  # noqa: E402

from feishu_client import FeishuClient, FeishuError, load_env  # noqa: E402
from budget import Budget  # noqa: E402
from memory import Memory, should_capture  # noqa: E402
from sessions import SessionStore  # noqa: E402
import session_log  # noqa: E402
import imaging  # noqa: E402
import roster as _roster  # noqa: E402
import jobs as _jobs  # noqa: E402
import roles as _roles  # noqa: E402
import meeting as _meeting  # noqa: E402
import personal as _personal  # noqa: E402
import larkcli as _larkcli  # noqa: E402

HISTORY_FILE = HERE / ".cache" / "history.json"
LOG_FILE = HERE / ".cache" / "bridge.log"
GEN_DIR = HERE / ".cache" / "images"
SEEN_MAX = 500
HISTORY_TURNS = 2  # 只留 2 轮，且仅用于理解指代，避免把旧话题带回来
HISTORY_TTL_SEC = 3600  # 超过 1 小时的旧对话不再注入提示词（防止"翻旧账"）

# 定时任务（jobs.py）：电脑休眠/刚唤醒时网络往往还没好，别把任务判死
JOB_TICK_SEC = 20  # 每 20 秒扫一次到点的定时任务
JOB_PREARM_SEC = 25  # 会议室任务提前 25 秒唤醒，做飞书时钟校准 / TLS 预热 / 预建日程
JOB_LATE_SEC = 60  # 迟到超过 60 秒＝多半是休眠唤醒，先等网络再执行
JOB_START_GRACE_SEC = 60  # 会议开始超过这么久还轮到它，就算睡过头、不再去订
JOB_STALE_HOURS = 12  # 迟到超过这么多小时就跳过并问主人，别按错日期瞎办
NET_WAIT_SEC = 240  # 唤醒后最多等这么久让网络回来
NET_RETRY_LIMIT = 12  # 网络类失败最多重试几次
NET_RETRY_BASE = 30  # 首次重试间隔（秒），之后按次数加长
NET_RETRY_MAX = 180  # 单次重试间隔上限（秒）
NET_ERROR_HINTS = (
    "[network]",
    "getaddrinfo",
    "name or service not known",
    "temporary failure in name resolution",
    "network is unreachable",
    "connection reset",
    "timed out",
    "connection aborted",
)

# 绝对日期：20261128 / 2026-12-02 / 2026年12月2日 / 12月2日
_ABS_DATE_RE = re.compile(
    r"\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*[日号]?"
    r"|\d{8}"
    r"|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?"
)


def has_absolute_date(text: str) -> bool:
    """文本里带不带绝对日期。

    带绝对日期的任务不怕迟到——指定哪天就是哪天；只有"明天 / 周六 / 今晚"
    这种相对写法，迟到之后会被按"现在"重新算，才可能订到别的日子。
    """
    return bool(_ABS_DATE_RE.search(text or ""))


def is_network_error(text: str) -> bool:
    """这条失败是不是"网络/DNS 还没就绪"，是的话值得等一会儿重试。"""
    low = (text or "").lower()
    return any(hint in low for hint in NET_ERROR_HINTS)


# 代发消息：先预览再确认，避免一句话就把内容发到别人那儿
SEND_CONFIRM_SEC = 300
CONFIRM_WORDS = (
    "确认", "确定", "确认发", "发吧", "可以发", "发", "没问题", "就这样发",
    "好的发", "嗯发", "发过去", "确实", "对，发", "yes", "ok", "okay",
)
CANCEL_WORDS = ("算了", "取消", "不发", "别发", "不用了", "先别", "停", "no", "撤回")

# 飞书支持的表情类型（实测有效的那些）；收到消息时随机贴一个当"已收到"
EMOJI_POOL = (
    "OK",
    "THUMBSUP",
    "SMILE",
    "MUSCLE",
    "DONE",
    "HEART",
    "CLAP",
    "LAUGH",
    "BLUSH",
    "THINKING",
    "WAVE",
    "PARTY",
    "SALUTE",
    "WINK",
    "GIFT",
    "SLEEP",
    "DROOL",
)


# --------------------------------------------------------------------- 日志
def log(msg: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    print(line, flush=True)
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


# ------------------------------------------------------------------- 配置
@dataclass
class Settings:
    app_id: str
    app_secret: str
    bot_open_id: str = ""
    allowed_open_ids: set[str] = field(default_factory=set)
    allowed_chats: set[str] = field(default_factory=set)
    dsh_cli: str = ""
    dsh_patch: str = ""
    workdir: str = ""
    dsh_home: str = ""
    agent_timeout: int = 900
    mode: str = "headless"  # headless | echo
    react_emoji: str = "random"  # random / 具体表情名（如 THUMBSUP）/ off
    persona_file: str = ""  # 人设文件，默认同目录 persona.md
    notify_open_id: str = ""  # 进度汇报发给谁（默认本人）
    image_engine: str = "auto"  # auto | arkcli | openai | siliconflow | pollinations
    image_count: int = 3  # /搜图 默认发几张
    openai_key: str = ""
    openai_base: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-image-1"
    sf_key: str = ""
    sf_base: str = "https://api.siliconflow.cn/v1"
    sf_model: str = "black-forest-labs/FLUX.1-schnell"
    image_size: str = "1024x1024"
    proxy: str = ""  # 出图用的本地代理，如 http://127.0.0.1:7890；留空自动探测
    progress_fast_sec: int = 60  # 前 5 次每 60 秒
    progress_fast_times: int = 5
    progress_slow_sec: int = 600  # 之后每 10 分钟
    chat_max_chars: int = 60  # 闲聊回复的软字数上限
    session_idle_sec: int = 7200  # 会话空闲 2 小时后重开
    session_max_turns: int = 20  # 或累计 20 轮后重开
    session_max_input_tokens: int = 80_000  # 或累计输入 8 万 token 后重开
    dsh_eco_patch: str = ""  # 省电档 patch（预算 80% 之后用）
    budget_monthly_cny: float = 80.0
    budget_days: int = 30
    budget_cost_per_m_tokens: float = 2.0  # 元/百万 token（混合估算）
    owner_open_id: str = ""  # 主人自己的 open_id；只有这个人有全部权限
    chat_groups: set[str] = field(default_factory=set)  # 闲聊模式的群：不用 @ 也会接话

    @classmethod
    def load(cls) -> "Settings":
        # .env 优先于进程环境变量：否则从 DSH 终端里启动时会被外壳的 DSH_HOME 覆盖掉
        dotenv = load_env(HERE / ".env")

        def get(name: str, default: str = "") -> str:
            value = dotenv.get(name)
            if value:
                return value
            return os.environ.get(name, default)

        env = os.environ

        def split(name: str) -> set[str]:
            return {x.strip() for x in get(name).split(",") if x.strip()}

        return cls(
            app_id=get("APP_ID"),
            bot_open_id=get("BOT_OPEN_ID"),
            app_secret=get("APP_SECRET"),
            allowed_open_ids=split("ALLOWED_OPEN_IDS")
            or ({get("DEFAULT_OPEN_ID")} if get("DEFAULT_OPEN_ID") else set()),
            allowed_chats=split("ALLOWED_CHATS"),
            dsh_cli=get("DSH_CLI", r"D:\DEEPSEEK HARNESS\resources\runtime\cli\bin\dsh.cmd"),
            dsh_patch=get("DSH_PATCH", str(HERE / "dsh-headless.patch.yml")),
            workdir=get("BRIDGE_WORKDIR", str(HERE.parent)),
            dsh_home=get("DSH_HOME"),
            agent_timeout=int(get("AGENT_TIMEOUT_SEC", "900") or 900),
            mode=get("BRIDGE_MODE", "headless"),
            react_emoji=get("REACT_EMOJI", "random"),
            persona_file=get("PERSONA_FILE", str(HERE / "persona.md")),
            notify_open_id=get("NOTIFY_OPEN_ID") or get("DEFAULT_OPEN_ID"),
            image_engine=get("IMAGE_ENGINE", "auto"),
            image_count=int(get("IMAGE_COUNT", "3") or 3),
            openai_key=get("OPENAI_API_KEY"),
            openai_base=get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
            openai_model=get("OPENAI_IMAGE_MODEL", "gpt-image-1"),
            sf_key=get("SILICONFLOW_API_KEY"),
            sf_base=get("SILICONFLOW_BASE_URL", "https://api.siliconflow.cn/v1"),
            sf_model=get("SILICONFLOW_IMAGE_MODEL", "black-forest-labs/FLUX.1-schnell"),
            image_size=get("IMAGE_SIZE", "1024x1024"),
            proxy=get("PROXY_URL"),
            progress_fast_sec=int(get("PROGRESS_FAST_SEC", "60") or 60),
            progress_fast_times=int(get("PROGRESS_FAST_TIMES", "5") or 5),
            progress_slow_sec=int(get("PROGRESS_SLOW_SEC", "600") or 600),
            chat_max_chars=int(get("CHAT_MAX_CHARS", "60") or 60),
            session_idle_sec=int(get("SESSION_IDLE_SEC", "7200") or 7200),
            session_max_turns=int(get("SESSION_MAX_TURNS", "20") or 20),
            session_max_input_tokens=int(get("SESSION_MAX_INPUT_TOKENS", "80000") or 80000),
            dsh_eco_patch=get("DSH_ECO_PATCH", str(HERE / "dsh-headless-eco.patch.yml")),
            budget_monthly_cny=float(get("BUDGET_MONTHLY_CNY", "80") or 80),
            budget_days=int(get("BUDGET_DAYS", "30") or 30),
            budget_cost_per_m_tokens=float(get("COST_PER_M_TOKENS", "2.0") or 2.0),
            owner_open_id=get("OWNER_OPEN_ID") or get("DEFAULT_OPEN_ID"),
            chat_groups=split("CHAT_GROUPS"),
        )


# ------------------------------------------------------------------ 历史
class History:
    def __init__(self, path: Path = HISTORY_FILE):
        self.path = path
        self.data: dict[str, list[list[str]]] = {}
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            self.data = {}
        self.lock = threading.Lock()

    def get(self, key: str) -> list[list[str]]:
        """只返回 HISTORY_TTL_SEC 内的最近几轮；过期的旧话题不再进入提示词。"""
        now = time.time()
        with self.lock:
            turns = self.data.get(key, [])
            fresh = [
                t
                for t in turns
                if len(t) >= 3 and isinstance(t[2], (int, float)) and now - float(t[2]) < HISTORY_TTL_SEC
            ]
            return [[t[0], t[1]] for t in fresh][-HISTORY_TURNS:]

    def add(self, key: str, user: str, assistant: str) -> None:
        with self.lock:
            turns = self.data.setdefault(key, [])
            turns.append([user[:2000], assistant[:4000], time.time()])
            del turns[:-HISTORY_TURNS]
            self._flush()

    def reset(self, key: str) -> None:
        with self.lock:
            self.data.pop(key, None)
            self._flush()

    def reset_all(self) -> None:
        with self.lock:
            self.data.clear()
            self._flush()

    def _flush(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass


# ------------------------------------------------------------------ Agent
# 这些字样出现在 stderr 里时，多半是启动阶段的 ACL / 锁文件 / 沙箱问题，重试一次通常能过
TRANSIENT_MARKERS = (
    "EPERM",
    "EACCES",
    "EBUSY",
    "CreateFileW",
    "Win32 5",
    "dsh-acl-locks",
    "riprgrep",
    "lock",
)

# 只有这些才值得换一个 DSH_HOME 重试；「会话不存在」「没登录」换目录也没用
HOME_SWITCH_MARKERS = (
    "EPERM",
    "EACCES",
    "EBUSY",
    "CreateFileW",
    "Win32 5",
    "dsh-acl-locks",
)


def _session_gone(err: str) -> bool:
    """缓存的 session id 在这个 DSH_HOME 里已经不存在（换了目录 / 被清理 / 桌面端重建）。"""
    e = err or ""
    return "does not exist" in e and "session" in e.lower()


def ensure_bridge_home(home: str) -> None:
    """准备一个可写的 DSH_HOME，凭证用硬链接复用桌面端的登录状态。

    直接写 ``%USERPROFILE%\\.dsh`` 在这台机器上会被运行环境拒绝（EPERM），
    所以无头 agent 一律用工作区内的目录。
    """
    if not home:
        return
    path = Path(home)
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        log(f"⚠ 无法创建 DSH_HOME {path}：{exc}")
        return

    cred = path / ".credentials.yaml"
    if cred.exists():
        return
    src = Path(os.environ.get("USERPROFILE", "")) / ".dsh" / ".credentials.yaml"
    if not src.is_file():
        log(f"⚠ 找不到桌面端凭证 {src}，agent 可能报 ACCOUNT_SIGN_IN_REQUIRED")
        return
    try:  # 硬链接：不复制密钥，桌面端重新登录后自动同步
        subprocess.run(
            ["cmd", "/c", "mklink", "/H", str(cred), str(src)],
            capture_output=True,
            timeout=30,
        )
    except Exception as exc:  # noqa: BLE001
        log(f"硬链接凭证失败：{exc}")
    if not cred.exists():
        try:
            shutil.copy2(src, cred)
            log("⚠ 已改为复制凭证（桌面端重新登录后需要重新复制）")
        except OSError as exc:
            log(f"⚠ 复制凭证也失败：{exc}")


def _spawn(cmd: list[str], prompt: str, workdir: str, env: dict, timeout: int, creation: int):
    """返回 CompletedProcess，或字符串形式的直接错误。"""
    try:
        return subprocess.run(
            cmd,
            input=prompt.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=workdir,
            env=env,
            timeout=timeout,
            creationflags=creation,
        )
    except subprocess.TimeoutExpired:
        return "TIMEOUT"
    except FileNotFoundError:
        return "NOEXE"


def _candidate_homes(settings: Settings) -> list[str]:
    """首选默认 DSH_HOME（会话能和桌面端共享），失败再退到工作区内的备用目录。"""
    fallback = str(HERE / ".dsh-bridge-fallback")
    primary = settings.dsh_home or ""
    homes = [primary]
    if not primary or Path(primary).resolve() != Path(fallback).resolve():
        homes.append(fallback)
    return homes


def _run_streaming(
    settings: Settings,
    prompt: str,
    env: dict,
    *,
    timeout: int,
    creation: int,
    on_state=None,
    patch: str | None = None,
    session_id: str | None = None,
) -> tuple[int, str, str, dict]:
    """跑一次 dsh headless --json，边读事件边回调进度。

    返回 (exit_code, final_text, stderr, state)；state 里带 in_tokens / out_tokens / session。
    注意：--patch 必须放在 --json 之前，否则 headless 会报 unknown option。
    """
    cmd = [
        settings.dsh_cli, "headless",
        "--patch", patch or settings.dsh_patch,
    ]
    if session_id:
        cmd += ["--session-id", session_id]
    cmd += ["--json", "-"]
    state: dict = {"step": 0, "tool": "", "phase": "", "session": "", "text": "",
                   "in_tokens": 0, "out_tokens": 0}
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=settings.workdir,
            env=env,
            creationflags=creation,
        )
    except FileNotFoundError:
        return 127, "", f"找不到 dsh 命令：{settings.dsh_cli}", state

    try:
        proc.stdin.write(prompt.encode("utf-8"))
        proc.stdin.close()
    except OSError:
        pass

    deadline = time.time() + timeout
    final_text = ""
    stderr_lines: list[str] = []

    def drain_err() -> None:
        for raw in proc.stderr:  # type: ignore[union-attr]
            stderr_lines.append(raw.decode("utf-8", "replace").rstrip())

    t_err = threading.Thread(target=drain_err, daemon=True)
    t_err.start()

    killed = False
    for raw in proc.stdout:  # type: ignore[union-attr]
        if time.time() > deadline:
            killed = True
            proc.kill()
            break
        line = raw.decode("utf-8", "replace").strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        etype = ev.get("type")
        if etype == "session":
            state["session"] = ev.get("sessionId", "")
        elif etype == "status":
            state["phase"] = ev.get("phase", "")
            if ev.get("step"):
                state["step"] = ev["step"]
            usage = ev.get("usage")  # step_end 带 token 用量
            if isinstance(usage, dict):
                state["in_tokens"] = state.get("in_tokens", 0) + int(usage.get("inputTokens") or 0)
                state["out_tokens"] = state.get("out_tokens", 0) + int(usage.get("outputTokens") or 0)
        elif etype == "tool_call":
            state["tool"] = ev.get("tool", "")
            state["last_input"] = (ev.get("input") or {}).get("description", "")
        elif etype == "thinking":
            state["phase"] = "thinking"
            state["tool"] = ""
        elif etype == "tool_result":
            state["tool_status"] = ev.get("status", "")
        elif etype == "text":
            state["text"] = ev.get("text", "")
        elif etype == "final":
            final_text = ev.get("text", "") or ""
        elif etype == "error":
            stderr_lines.append(str(ev.get("message", ""))[:500])
        if on_state is not None:
            on_state(state)

    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    t_err.join(timeout=3)

    out = final_text or state.get("text", "")
    if killed:
        stderr_lines.append(f"（超过 {timeout}s 被中止）")
    return proc.returncode, out, "\n".join(stderr_lines), state


def run_agent(
    settings: Settings,
    prompt: str,
    *,
    timeout: int | None = None,
    on_state=None,
    usage: dict | None = None,
    patch: str | None = None,
    session_id: str | None = None,
    session_out: dict | None = None,
) -> str:
    """调本地 dsh headless，返回最终回答文本。

    防御性设计：启动阶段遇到 ACL / 锁文件类拒绝时，先在原地重试一次，
    仍失败就换到工作区内的备用 DSH_HOME 再试，避免整轮对话直接失败。
    usage 若传入 dict，会被填入 {"in": 输入 token, "out": 输出 token}。
    patch 用于按预算档位切换「正常 / 省电」的模型配置。
    session_id 传入则续用已有会话；session_out 会被填入 {"id": 实际会话 id, "new": 是否新建}。
    """
    timeout = timeout or settings.agent_timeout
    creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0
    started = time.time()
    used_home = ""
    last_err = ""
    final_out = ""
    rc = 1

    for home in _candidate_homes(settings):
        ensure_bridge_home(home)
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        # 从桌面端 / 别的 agent 会话里继承来的变量会把无头 agent 带偏：
        # DSH_PROFILE=desktop 会让它用桌面档跑（没有账号 provider、也没有我们的 patch），
        # 表现就是 ACCOUNT_SIGN_IN_REQUIRED；DSH_SESSION_ID 会让它以为自己在别人的会话里。
        for leaked in ("DSH_PROFILE", "DSH_PROFILE_DIR", "DSH_SESSION_ID", "DSH_SHELL", "DSH_WEB_URL"):
            env.pop(leaked, None)
        env["DSH_PROFILE"] = "headless"
        if home:
            env["DSH_HOME"] = home

        for attempt in (1, 2):
            remaining = max(30, int(timeout - (time.time() - started)))
            rc, final_out, last_err, run_state = _run_streaming(
                settings, prompt, env, timeout=remaining, creation=creation,
                on_state=on_state, patch=patch, session_id=session_id,
            )
            if usage is not None and run_state:
                usage["in"] = usage.get("in", 0) + int(run_state.get("in_tokens", 0))
                usage["out"] = usage.get("out", 0) + int(run_state.get("out_tokens", 0))
            if session_out is not None and run_state.get("session"):
                session_out["id"] = run_state["session"]
                session_out["new"] = not session_id
            used_home = home or "(默认)"
            if rc == 0:
                break
            if session_id and _session_gone(last_err):
                # 会话 id 是跟着 DSH_HOME 走的：换过目录 / 被清理后这个 id 就没了。
                # 直接开新会话，别为了一个死掉的 id 去换 DSH_HOME（换了更没救）。
                log("cached session gone; starting a new one in this DSH_HOME")
                session_id = None
                if session_out is not None:
                    session_out["reset"] = True
                if attempt == 1:
                    continue
            transient = any(marker in last_err for marker in TRANSIENT_MARKERS)
            first = (last_err.splitlines() or [""])[-1][:160]
            log(f"agent run failed rc={rc} home={used_home} transient={transient} :: {first}")
            if attempt == 1 and transient:
                time.sleep(1.5)
                continue
            break

        if rc == 0:
            break
        if any(m in last_err for m in HOME_SWITCH_MARKERS):
            log(f"still failing; switching DSH_HOME away from {used_home} ...")
            continue
        break

    elapsed = time.time() - started
    log(f"agent done in {elapsed:.1f}s exit={rc} out={len(final_out)}B err={len(last_err)}B home={used_home}")
    if rc != 0 and not final_out:
        hint = (
            "\n\n（疑似启动期被 ACL / 锁文件拒绝，已自动重试并切换配置目录仍失败；"
            "需要清理 %TEMP%\\dsh-acl-locks 后重启 DSH，详见 README）"
            if any(m in last_err for m in TRANSIENT_MARKERS)
            else ""
        )
        tail = [line for line in last_err.splitlines() if line.strip()][-6:]
        body = "\n".join(tail) if tail else "（无输出）"
        return f"❌ Agent 执行失败（DSH_HOME={used_home}）：\n{body}{hint}"
    if not final_out:
        return "（agent 没有输出内容）"
    return final_out.strip()


class ProgressReporter:
    """任务跑起来后，按节奏私聊汇报进度。

    规则（按主人要求）：先每 60 秒汇报一次，最多 5 次；之后改成每 600 秒一次。
    """

    def __init__(
        self,
        client: FeishuClient,
        open_id: str,
        task: str,
        *,
        fast_interval: int = 60,
        fast_times: int = 5,
        slow_interval: int = 600,
    ):
        self.client = client
        self.open_id = open_id
        self.task = " ".join(task.split())[:40]
        self.fast_interval = fast_interval
        self.fast_times = fast_times
        self.slow_interval = slow_interval
        self.state: dict = {}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.started_at = time.time()

    def update(self, state: dict) -> None:
        self.state = dict(state)

    def start(self) -> None:
        if not self.open_id:
            return
        self._thread = threading.Thread(target=self._loop, name="progress", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _describe(self) -> str:
        st = self.state
        bits = []
        if st.get("step"):
            bits.append(f"第 {st['step']} 步")
        tool = st.get("tool")
        if tool:
            label = {"pwsh": "在跑命令", "read": "在读文件", "grep": "在搜内容", "glob": "在找文件",
                     "web_search": "在联网搜索", "write": "在写文件", "edit": "在改文件"}.get(tool, f"在用 {tool}")
            bits.append(label)
        elif st.get("phase") == "thinking":
            bits.append("在思考")
        return "、".join(bits) or "在处理中"

    def _send(self, index: int) -> None:
        minutes = max(1, round((time.time() - self.started_at) / 60))
        tail = "（之后改为每 10 分钟汇报）" if index == self.fast_times else ""
        text = (
            f"⏱ 进度 {index} · 已跑 {minutes} 分钟\n"
            f"现在：{self._describe()}\n"
            f"任务：{self.task}…\n"
            f"{tail}"
        ).rstrip()
        try:
            self.client.send_text(self.open_id, text)
            log(f"progress #{index} sent ({minutes} min)")
        except FeishuError as exc:
            log(f"progress send failed: {exc}")

    def _loop(self) -> None:
        index = 0
        while not self._stop.is_set():
            index += 1
            delay = self.fast_interval if index <= self.fast_times else self.slow_interval
            if self._stop.wait(delay):
                return
            if self._stop.is_set():
                return
            self._send(index)


_PERSONA_CACHE: dict[str, tuple[float, str]] = {}

# 判断"这条是闲聊还是干活"用的词表（不额外调模型，零延迟零成本）
WORK_MARKERS = (
    "帮", "查", "找一下", "找找", "看下", "看看", "分析", "整理", "汇总", "统计", "合并", "拆分",
    "排序", "筛选", "生成", "画", "写", "改", "部署", "安装", "配置", "下载", "上传", "导出",
    "发给", "发一份", "报表", "数据", "文件", "文件夹", "表格", "文档", "ppt", "excel", "代码",
    "脚本", "报错", "日志", "接口", "服务", "命令", "总结", "翻译", "列出", "对比", "计算",
    "跑一下", "执行", "修复", "优化", "检查", "核对", "为什么", "怎么", "如何", "能不能",
    "可不可以", "是否", "有没有", "进度", "待办", "任务", "定时", "开机", "自启",
)
CHAT_MARKERS = (
    "你好", "在吗", "在不在", "早", "晚安", "哈哈", "呵呵", "嘿嘿", "嗯", "哦", "好的", "收到",
    "累", "困", "饿", "开心", "难过", "无聊", "烦", "服了", "无语", "笑死", "绝了", "哈哈",
    "谢谢", "谢啦", "爱你", "厉害", "牛", "加油", "么么", "抱抱", "摸摸", "生日快乐", "辛苦了",
    "睡了", "吃饭", "摸鱼", "吐槽", "聊", "随便说", "在干嘛", "干嘛呢",
)


def classify_intent(text: str) -> str:
    """粗略判断一条消息是「闲聊」还是「干活」。

    只要命中活儿的关键词就是 work；否则一律当闲聊（旧版本按“超过 10 字算干活”，
    结果群里随口一句 20 字的玩笑话也被当成任务，回了长篇）。
    """
    t = text.strip()
    if not t:
        return "chat"
    if any(m in t for m in WORK_MARKERS):
        return "work"
    return "chat"


# 「给张芙浩发个消息：明天十点开会」「跟王凡帆说一声…」「转告李四…」
_SENDTO_PATTERNS = (
    re.compile(
        r"^(?:帮我|替我|麻烦|请)?\s*(?:给|跟|向|和|对)\s*@?\s*([^\s:：,，、]{1,20}?)\s*"
        r"(?:发(?:个|一条|条|一下)?\s*(?:消息|信息|私信|话)?|说(?:一声|一句|声|句)?|"
        r"转告|转达|讲(?:一声|一句)?|留言|带个话)\s*[:：,，]?\s*(.*)$",
        re.S,
    ),
    re.compile(
        r"^(?:帮我|替我|麻烦|请)?\s*(?:转告|转达|告诉)\s*@?\s*([^\s:：,，、]{1,20})\s*[:：,，]?\s*(.*)$",
        re.S,
    ),
)

# 这些名字明显不是人，别把普通聊天劫持成"代发"
_NOT_A_NAME = ("你", "我", "他", "她", "大家", "自己", "机器人", "助手", "所有人", "群里")

# 「同事 / 访客 / 陌生人」这类中文档位写法 → 内部档位
_LEVEL_WORDS = {
    "主人": _roles.OWNER, "owner": _roles.OWNER, "自己": _roles.OWNER,
    "同事": _roles.COLLEAGUE, "colleague": _roles.COLLEAGUE, "常聊": _roles.COLLEAGUE,
    "访客": _roles.GUEST, "guest": _roles.GUEST, "临时": _roles.GUEST,
    "陌生人": _roles.STRANGER, "stranger": _roles.STRANGER, "不认识": _roles.STRANGER,
}


def _level_word(word: str) -> str:
    """把中文/英文档位写法换成内部档位；认不出来返回空串。"""
    return _LEVEL_WORDS.get((word or "").strip().lower(), "") or _LEVEL_WORDS.get((word or "").strip(), "")


def detect_sendto(text: str) -> tuple[str, str] | None:
    """识别「帮我把话转给某人」。只认名册里有的名字，避免误伤普通聊天。

    返回 (名字, 内容)；内容可能为空（用户只说了"给张芙浩发个消息"，没说发什么）。
    """
    t = (text or "").strip()
    if not t or t.startswith("/"):
        return None
    for pattern in _SENDTO_PATTERNS:
        m = pattern.match(t)
        if not m:
            continue
        target = (m.group(1) or "").strip()
        content = (m.group(2) or "").strip().lstrip(":：,，").strip()
        if not target or target in _NOT_A_NAME:
            return None
        if target.startswith("ou_"):
            return (target, content)
        hit = _roster.resolve(target)
        if hit:
            name = hit[0]
            # 名字被正则截短时，内容开头会残留名字的后半截（"张芙浩 会议改到三点" → name="张"）
            for k in range(min(len(name), len(content)), 0, -1):
                if content.startswith(name[-k:]):
                    content = content[k:].strip().lstrip(":：,，").strip()
                    break
            return (name, content)
        return None
    return None


# ---- 定时任务： 「今晚23:00的时候订周日15:00的11楼会议室」
_SCHED_CUES = ("定时", "的时候", "到点", "闹钟")
_SCHED_LEAD = re.compile(r"^(?:在|给我|帮我|麻烦|请|你)+\s*")
_SCHED_TAIL = re.compile(
    r"[，,。;；]?\s*(?:成功后|完了|之后|完事)?\s*(?:给我|发我|通知我|告诉我|叫我|回我).*$"
)
# 句子里的「日期片段」，用来把「触发时间」和「要办的事」切开
_SPAN_DAY = re.compile(
    r"\d{8}(?!\d)"
    r"|\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}(?!\d)"
    r"|\d{1,2}\s*月\s*\d{1,2}\s*[日号]"
    r"|(?<![\d:])\d{1,2}\s*[/\-]\s*\d{1,2}(?![\d:])"
    r"|大后天|后天|今[天晚早]|明[天晚]|后晚"
    r"|(?:下下|下|这|本)?(?:周|星期|礼拜)[一二三四五六日天]"
)
_SPAN_TIME = re.compile(
    r"\s*(?:凌晨|早上|上午|中午|下午|傍晚|晚上|夜里|午夜)?\s*"
    r"(?:\d{1,2}\s*[:：]\s*\d{1,2}(?:\s*[:：]\s*\d{1,2})?"
    r"|\d{1,2}\s*[点時时]\s*(?:半|一刻|三刻|\d{1,2}\s*分?)?"
    r"|(?<![\d])\d{4}(?![\d]))"
)


def _split_two_times(body: str) -> tuple[str, str] | None:
    """句子里出现两个日期片段时，切出「第一个=触发点」「第二个起=要办的事」。"""
    days = list(_SPAN_DAY.finditer(body))
    if len(days) < 2:
        return None
    first = days[0]
    end = first.end()
    tm = _SPAN_TIME.match(body, end)
    if tm and tm.start() == end:
        end = tm.end()
    when_text = body[first.start():end].strip()
    content = body[end:].strip()
    content = re.sub(r"^(?:的时候|时候|时)\s*[，,]?\s*", "", content)
    return (when_text, content)


def detect_schedule(text: str) -> tuple[object, str] | None:
    """识别定时请求，返回 (什么时候动手, 要办的事)。"""
    t = (text or "").strip()
    if not t or t.startswith("/"):
        return None
    body = _SCHED_LEAD.sub("", t).strip()
    when_text, content = "", ""

    # ① 一句话里两个时间：第一个是触发点（「20261129 8:00 预定 20261202 9:30 的 11 楼无界堂」）
    two = _split_two_times(body)
    if two:
        when_text, content = two

    # ② 老写法：「<时间>的时候 <做什么>」「定时 <时间> <做什么>」
    if not when_text:
        if "的时候" in body:
            left, right = body.split("的时候", 1)
            when_text, content = left.strip(), right.strip()
        else:
            m = re.match(r"(?:定时|到点|闹钟)\s*[:：]?\s*(\S+)\s+(.+)", body)
            if m:
                when_text, content = m.group(1), m.group(2)
            else:
                m = re.match(r"(.+?)\s*(?:定时|到点|提醒我)\s*(.+)", body)
                if m:
                    when_text, content = m.group(1), m.group(2)

    if not when_text or not any(c in t for c in _SCHED_CUES + ("预定", "预约", "订")):
        return None
    content = _SCHED_TAIL.sub("", content).strip(" ，,。；;")
    if not content:
        return None

    import meeting as _m

    when = _m.parse_when(when_text)
    if not when:
        # 只说了钟点没说哪天：按「今天这个点」，已经过了就顺延到明天
        for prefix in ("今天", "明天"):
            cand = _m.parse_when(prefix + when_text)
            if cand and cand[0] > datetime.now():
                when = cand
                break
            if cand and not when:
                when = cand
    if not when:
        return None
    return (when[0], content)


_PER_MAIL = re.compile(r"(?:看|查|翻|读)(?:一下|看|翻)?(?:我)?(?:的)?(?:邮件|收件箱|邮箱)|(?:有什么|有|有没有|没有)(?:新)?邮件")
_PER_MAIL_READ = re.compile(r"(?:读|看|打开)\s*第?\s*(\d{1,2})\s*封?\s*邮件")
_PER_AGENDA = re.compile(r"(?:看|查)(?:一下|看)?(?:我)?(?:的)?(?:日程|日历)|我(?:今天|明天|后天|这周|本周|下周)?(?:有|要开)(?:什么|哪些|几个|几场)?会(?:议)?")
_PER_CHAT = re.compile(r"([\u4e00-\u9fa5A-Za-z0-9\-_]{2,20})群(?:里)?(?:最近|刚才|今天)?(?:都)?(?:在)?说(?:了)?(?:什么|啥|些什么)")
_PER_SEARCH = re.compile(r"(?:在)?我?的?(?:飞书)?(?:消息|聊天记录)(?:里|中)(?:搜|找)(?:一下|搜)?\s*[:：]?\s*(.+)")


def detect_personal(text: str) -> tuple[str, tuple] | None:
    """识别「看邮件 / 看日程 / 某群最近聊了啥 / 在消息里搜 X」。返回 (kind, args)。"""
    t = (text or "").strip()
    if not t or t.startswith("/"):
        return None
    m = _PER_MAIL_READ.search(t)
    if m:
        return ("mailread", (m.group(1),))
    if _PER_MAIL.search(t):
        n = 8
        d = re.search(r"(\d{1,2})\s*封", t)
        if d:
            n = max(1, min(20, int(d.group(1))))
        return ("mail", ("INBOX", n))
    if _PER_AGENDA.search(t):
        days = 1
        if "明天" in t:
            days = 2
        if "后天" in t:
            days = 3
        if "这周" in t or "本周" in t:
            days = 7
        if "下周" in t:
            days = 14
        d = re.search(r"(\d{1,2})\s*天", t)
        if d:
            days = max(1, min(30, int(d.group(1))))
        return ("agenda", (days,))
    m = _PER_CHAT.search(t)
    if m:
        name = m.group(1).strip()
        if name and name not in ("这个", "那个", "什么", "哪个", "咱们", "我们"):
            return ("history", (name, 10))
    m = _PER_SEARCH.search(t)
    if m:
        kw = m.group(1).strip(" ：:，。！!？?")
        if kw:
            return ("search", (kw,))
    return None


_DOC_URL = re.compile(r"https?://\S+/(?:docx|docs|wiki|sheets|base)/[A-Za-z0-9]+")
_DOC_FIND = re.compile(
    r"(?:找|搜|查)(?:一下|找|搜|点|些|几个|几份)?(?:关于|和)?\s*(.{2,20}?)\s*的?(?:文档|资料|文件|纪要)"
)


def detect_doc(text: str) -> tuple[str, tuple] | None:
    """识别「读这篇文档 <链接>」与「找一下关于 X 的文档」。返回 (kind, args)。"""
    t = (text or "").strip()
    if not t or t.startswith("/"):
        return None
    m = _DOC_URL.search(t)
    if m:
        return ("doc", (m.group(0),))
    m = _DOC_FIND.search(t)
    if m:
        kw = m.group(1).strip(" 　，,。:：")
        kw = re.sub(r"^(?:点|些|几个|几份)", "", kw).strip()
        if kw and kw not in ("你", "我", "这个", "那个"):
            return ("docfind", (kw,))
    return None


GEN_VERBS = ("绘制", "生成", "生图", "出图", "来一张", "来几张", "来张", "来点", "画")
QUANTIFIERS = ("一张", "一只", "一个", "一幅", "张图", "张", "个", "点", "批", "只", "幅", "图片", "图")
# 出现这些词说明要的是"文件/材料"，不是画
NOT_IMAGE_NOUNS = (
    "报表", "表格", "报告", "文档", "数据", "excel", "ppt", "清单", "总结", "方案",
    "代码", "脚本", "邮件", "名单", "周报", "日报", "合同", "发票",
)


IMAGE_NOUNS = ("图片", "照片", "壁纸", "头像", "图")
SEARCH_CUES = ("找", "搜")


def detect_image_search(text: str) -> str:
    """「找几张猫的图片」这种是**搜图**（下载现成图），不是画图。

    返回要搜的关键词；不是搜图请求则返回空串。
    """
    t = " ".join(text.split())
    if not t or len(t) > 120:
        return ""
    if not any(c in t for c in SEARCH_CUES):
        return ""
    if not any(n in t for n in IMAGE_NOUNS):
        return ""
    if any(v in t for v in ("画", "绘制", "生成")):
        return ""  # 那是出图
    q = t
    for w in (
        "帮我", "给我", "请", "麻烦", "你", "能不能", "可以", "再", "来",
        "搜一下", "搜一搜", "搜", "找一下", "找一找", "找",
        "几张", "一张", "一些", "一下", "张", "点",
        "的图片", "的图", "图片", "照片", "壁纸", "头像", "图",
    ):
        q = q.replace(w, "")
    q = q.strip(" ，,：:。!?！？的")
    return q or t


def detect_image_request(text: str) -> str:
    """「画一张猫」「生成一个像素风兔娘插画」这种直接出图，不走 agent。

    返回要画的内容；不是画图请求则返回空串。规则：
    * 从消息里找**最后一个**出图动词（不要求出现在开头，也允许前面有别的描述）
    * 动词后面去掉量词，剩下的当画面描述
    * 排除「你画了吗」「这张图里有什么」这类反问，以及「生成一份报表」这类非画图需求
    """
    t = " ".join(text.split())
    if not t or len(t) > 300:
        return ""
    if any(k in t for k in ("这张图", "那个图", "图里", "是什么", "为什么", "怎么", "画了", "画过", "画完", "画得")):
        return ""
    if not any(v in t for v in GEN_VERBS):
        return ""

    pos, verb = -1, ""
    candidates: list[tuple[int, str]] = []
    for v in ("绘制", "生成", "生图", "出图", "来一张", "来几张", "来张", "来点"):
        i = t.rfind(v)
        if i >= 0:
            candidates.append((i, v))
    # 「画」要排除 插画/漫画/动画/壁画 这些词里的画
    for m in re.finditer(r"(?<![插漫动壁国年绘线图])画", t):
        candidates.append((m.start(), "画"))
    for i, v in candidates:
        if i > pos:
            pos, verb = i, v
    if pos < 0:
        return ""

    subject = t[pos + len(verb):].lstrip(" ，,：:")
    for q in QUANTIFIERS:
        if subject.startswith(q):
            subject = subject[len(q):]
            break
    subject = subject.strip(" ，,：:。!?！？")
    if not subject:
        return ""
    if any(n in subject for n in NOT_IMAGE_NOUNS) and not any(
        k in subject for k in ("图", "插画", "壁纸", "头像", "画")
    ):
        return ""
    if subject.startswith(("的", "了", "吗", "呢", "吧", "出", "过", "完")):
        return ""
    if all(ch in "了吗呢吧啊呀哦嗯的得了没么" for ch in subject):
        return ""
    return subject

def _persona_block(settings: Settings) -> str:
    """读取 persona.md（改完不用重启桥接，按 mtime 自动重载）。"""
    path = Path(settings.persona_file) if settings.persona_file else HERE / "persona.md"
    if not path.is_file():
        return "你是一只叫 MomoBit（桃桃比特）的兔娘助手，说话活泼但做事靠谱。"
    try:
        mtime = path.stat().st_mtime
        cached = _PERSONA_CACHE.get(str(path))
        if cached and cached[0] == mtime:
            return cached[1]
        text = path.read_text(encoding="utf-8").strip()
        _PERSONA_CACHE[str(path)] = (mtime, text)
        return text
    except OSError:
        return "你是一只叫 MomoBit（桃桃比特）的兔娘助手，说话活泼但做事靠谱。"


def build_prompt(
    settings: Settings,
    text: str,
    history: list[list[str]],
    mentioned: list[tuple[str, str]] | None = None,
    mode: str = "work",
    eco: bool = False,
    memory_text: str = "",
    slim: bool = False,
    group_digest: str = "",
) -> str:
    if slim:
        # 续用同一个 DSH 会话：人设/规则上次已经进过会话，这里只发这一轮的内容
        parts = [memory_text and ("【主人的长期设定】\n" + memory_text) or ""]
        parts = [p for p in parts if p]
        if group_digest:
            parts.append(group_digest)
        if mode == "chat":
            parts.append(f"（闲聊，{settings.chat_max_chars} 字以内，最多两句）")
        else:
            parts.append("（干活，直接给结论，800 字以内，别用 Markdown 列表符号）")
        parts.append(text)
        return "\n\n".join(parts)
    if eco:
        # 省电档：砍掉长人设和旧对话，只留最必要的行为约束（省的是输入 token）
        parts = [
            "你是 MomoBit（桃桃比特），一只像素兔娘助手。语气亲切但不卖萌，做事专业。",
            f"工作目录：{settings.workdir}",
            "要求：直接给结论，中文，别用 Markdown，需要分条就写 1. 2. 3.。",
        ]
    else:
        parts = [
            _persona_block(settings),
            f"你在飞书的群聊/私聊里和人聊天，是这个群里的一员。当前工作目录：{settings.workdir}",
            "",
            "【说话方式】",
            "- 保持 MomoBit 的语气，但别硬卖萌：一两句能说清就别写小作文，不要每次自我介绍或列清单。",
            "- 群里说话像群友、自然简短；私聊可以更亲近一点。",
            "- 回答会以纯文本发出，Markdown 不会渲染（**加粗**、#、`代码`、表格会原样显示），"
            "用短句、换行和「」分条即可。",
            "- 不要给自己设定固定项目角色（例如“我是帮你跟进某项申报的”），除非主人当下这么要求。",
            "",
            "【重要：不要翻旧账】",
            "- 只回应「主人这次说」的这一条。",
            "- 除非主人这次明确提到，否则不要主动提起以前聊过的任何具体话题"
            "（比如考证、职业资格、学历、补助申报、圆梦行动、截止时间等），也不要暗示“接着上次聊”。",
            "- 下面给的近期对话只用来理解代词和上下文，不是让你继续那些话题。",
        ]
    if group_digest:
        parts.append("\n" + group_digest)
    if memory_text:
        parts.append("\n【主人的长期设定（跨会话有效，必须遵守）】\n" + memory_text)
    if mode == "chat":
        parts.append(
            "\n【这条是闲聊，不是干活】\n"
            f"- 回答控制在 {settings.chat_max_chars} 个字以内（最多两句话），像朋友随口回一句。\n"
            "- 不要列清单、不要分点、不要追问一堆问题、不要主动派活儿或给方案。\n"
            "- 除非主人自己把话头引到工作上，否则不要提任务、进度、文件这些事情。"
        )
    elif eco:
        parts.append("\n【这条是干活】给结果，300 字以内，不确定就说不知道。")
    else:
        parts.append(
            "\n【这条是干活】\n"
            "- 直接给结论和结果，控制在 800 字以内；需要分条就用「1. 2. 3.」或直接换行，"
            "别用 Markdown 的 `- ` / `* ` 短横线列表（纯文本里会原样显示）。\n"
            "- 不确定的信息要说明不确定，不要编造。\n"
            "- 需要出图时**不要**自己调用 arkcli / 火山方舟 / 任何付费生成接口，"
            "直接告诉主人发「/画 描述」或「画一张 描述」，那是免费通道。\n"
            "- 找图/要图片时**不要**用文字回链接或网页地址；让主人发「/搜图 关键词」"
            "或直接说「找几张 xx 的图」，桥接会把图片下载好当图片发出来。"
        )
    if mentioned:
        people = "；".join(f"{name}（open_id={open_id}）" for name, open_id in mentioned)
        parts.append(
            f"\n这条消息里主人还 @ 了：{people}。"
            "\n想 @ 谁就直接写「@名字」（例如 @蓝色大肥鱼），系统会自动换成飞书的真 @——"
            "不要自己拼标签；万一非要写标签，引号必须是英文半角 \"，写成 "
            '<at user_id="ou_xxx"></at>，用中文引号或加反引号都会显示成代码。'
        )
    if history:
        parts.append(f"\n（仅供参考的最近 {len(history[-HISTORY_TURNS:])} 轮对话，不要主动延续这些话题）")
        for user, assistant in history[-HISTORY_TURNS:]:
            parts.append(f"主人：{user}\n你：{assistant}")
    parts.append(f"\n主人这次说：{text}")
    return "\n".join(parts)


# ------------------------------------------------------------------- 桥
class Bridge:
    def __init__(self, settings: Settings):
        self.s = settings
        if settings.owner_open_id:
            os.environ["OWNER_OPEN_ID"] = settings.owner_open_id
        self.client = FeishuClient(settings.app_id, settings.app_secret)
        self.history = History()
        self.seen: set[str] = set()
        self.queue: queue.Queue = queue.Queue()
        self.worker = threading.Thread(target=self._worker_loop, name="bridge-worker", daemon=True)
        self.bot_open_id = settings.bot_open_id or self._resolve_bot_open_id()
        self._draw_lock = threading.Lock()
        self._last_attention: dict[str, float] = {}
        self._pending_send: dict[str, dict] = {}
        self._known_ids: set[str] = set()  # 已经在查名字的 open_id，避免重复起线程
        self._active_jobs: set[str] = set()
        self._active_jobs_lock = threading.Lock()
        self.memory = Memory()
        self.sessions = SessionStore(
            idle_sec=settings.session_idle_sec,
            max_turns=settings.session_max_turns,
            max_input_tokens=settings.session_max_input_tokens,
        )
        self.budget = Budget(
            monthly_cny=settings.budget_monthly_cny,
            days=settings.budget_days,
            cost_per_m_tokens=settings.budget_cost_per_m_tokens,
        )

    def _resolve_bot_open_id(self) -> str:
        """群里判断"是否 @ 了我"必须用自己的 open_id，优先 .env，其次问接口。"""
        try:
            open_id = self.client.bot_info().get("open_id", "")
            if open_id:
                log(f"bot open_id = {open_id}")
            return open_id
        except FeishuError as exc:
            log(f"⚠ 获取 bot open_id 失败：{exc}")
            return ""

    # ---- 事件入口（在 lark ws 线程里被调用，必须快速返回）
    def on_message(self, data: P2ImMessageReceiveV1) -> None:
        try:
            event = data.event
            msg = event.message
            msg_id = msg.message_id
            if msg_id in self.seen:
                return
            self.seen.add(msg_id)
            if len(self.seen) > SEEN_MAX:
                self.seen.clear()

            chat_id = msg.chat_id
            chat_type = msg.chat_type  # p2p / group
            text = self._render_mentions(msg, self._extract_text(msg))
            others = self._others_mentioned(msg)
            image_key = self._image_key(msg)
            sender = getattr(getattr(event, "sender", None), "sender_id", None)
            open_id = getattr(sender, "open_id", "") if sender else ""
            sender_type = getattr(getattr(event, "sender", None), "sender_type", "") or ""

            log(f"recv chat={chat_id} type={chat_type} from={open_id} "
                f"text={text[:80]!r}{' [image]' if image_key else ''}"
                + (f" mentions={[n for n, _ in others]}" if others else ""))

            if sender_type.lower() == "app":
                # 别的机器人 / 自己发的：不接，否则会跟其它 bot 互相刷屏
                log("  -> ignored (sender is an app)")
                return

            if not self._allowed(open_id, chat_id):
                log("  -> ignored (not in allowlist)")
                return

            mentioned = self._mentioned_me(msg)
            chat_group = chat_id in self.s.chat_groups
            if chat_type == "group":
                if mentioned:
                    self._last_attention[chat_id] = time.time()
                    if chat_group:
                        log("  -> chat-mode group (mentioned)")
                elif image_key and time.time() - self._last_attention.get(chat_id, 0) < 120:
                    # 群里刚 @ 过我，紧接着发的图片也认（图片消息本身没法带 @）
                    log("  -> image accepted (within 2min of last @)")
                else:
                    log("  -> ignored (bot not @-mentioned)")
                    return

            if not text.strip() and not image_key:
                self._safe_reply(msg_id, "这条我处理不了，文字、图片都可以发我～")
                return
            self.queue.put((msg_id, chat_id, open_id, text.strip(), others, image_key, mentioned))
        except Exception:
            log("handler error:\n" + traceback.format_exc())

    @staticmethod
    def _image_key(msg) -> str:
        """图片消息的 image_key；不是图片返回空串。"""
        if getattr(msg, "message_type", "") != "image":
            return ""
        try:
            content = json.loads(getattr(msg, "content", "") or "{}")
        except (json.JSONDecodeError, TypeError):
            return ""
        return content.get("image_key", "") or ""

    def _others_mentioned(self, msg) -> list[tuple[str, str]]:
        """本条消息里 @ 到的其他人：[(名字, open_id)]，不含机器人自己。"""
        out: list[tuple[str, str]] = []
        for mention in getattr(msg, "mentions", None) or []:
            mid = getattr(mention, "id", None)
            open_id = getattr(mid, "open_id", "") if mid is not None else ""
            if not open_id or open_id == self.bot_open_id:
                continue
            name = getattr(mention, "name", "") or open_id
            out.append((name, open_id))
        return out

    def _mentioned_me(self, msg) -> bool:
        """这条消息是否 @ 了机器人本人（而不是 @ 别人）。"""
        mentions = getattr(msg, "mentions", None) or []
        if not mentions:
            return False
        me = self.bot_open_id
        if not me:
            # 拿不到自己的 open_id 时保守处理：只要 @ 了人就不回应
            log("  ⚠ 未知机器人 open_id，群消息一律忽略（可在 .env 设 BOT_OPEN_ID）")
            return False
        for mention in mentions:
            mid = getattr(mention, "id", None)
            open_id = getattr(mid, "open_id", "") if mid is not None else ""
            if open_id and open_id == me:
                return True
        return False

    def _render_mentions(self, msg, text: str) -> str:
        """把 @_user_1 占位符换成可读的 @名字；@ 机器人自己的那部分直接去掉，
        这样 "@机器人 /ping" 仍能识别成命令 "@张三 你怎么看" 也不会丢人名。"""
        for mention in getattr(msg, "mentions", None) or []:
            key = getattr(mention, "key", "") or ""
            if not key or key not in text:
                continue
            mid = getattr(mention, "id", None)
            open_id = getattr(mid, "open_id", "") if mid is not None else ""
            if open_id and open_id == self.bot_open_id:
                text = text.replace(key, " ")
            else:
                name = getattr(mention, "name", "") or open_id
                text = text.replace(key, f"@{name}")
        return " ".join(text.split())

    @staticmethod
    def _extract_text(msg) -> str:
        try:
            content = json.loads(msg.content)
        except (json.JSONDecodeError, TypeError):
            return ""
        mtype = msg.message_type
        if mtype == "text":
            return content.get("text", "")
        if mtype == "post":  # 富文本
            chunks: list[str] = []
            body = content.get("content") or []
            for line in body:
                for node in line:
                    if isinstance(node, dict) and node.get("tag") == "text":
                        chunks.append(node.get("text", ""))
            return " ".join(chunks)
        if mtype in ("image", "file", "audio", "media"):
            return ""
        return content.get("text", "")

    def _save_incoming_image(self, msg_id: str, image_key: str) -> Path | None:
        """把消息里的图片下载到本地，返回路径；失败返回 None。"""
        try:
            blob = self.client.download_resource(msg_id, image_key, kind="image")
        except FeishuError as exc:
            log(f"  ⚠ 下载图片失败：{exc}")
            return None
        inbox = HERE / ".cache" / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        ext = ".png" if blob[:4] == b"\x89PNG" else (".gif" if blob[:4] == b"GIF8" else ".jpg")
        path = inbox / f"{msg_id[-12:]}{ext}"
        try:
            path.write_bytes(blob)
        except OSError as exc:
            log(f"  ⚠ 保存图片失败：{exc}")
            return None
        return path

    def _allowed(self, open_id: str, chat_id: str) -> bool:
        # 认识的人（主人/同事/访客）一律放进来，具体能干什么由档位决定；
        # 陌生人再走旧的 open_id / chat_id 白名单（白名单为空时不拦）。
        # 闲聊模式的群：群里所有人都放进来（进群后按访客档只聊不办事）。
        if chat_id and chat_id in self.s.chat_groups:
            return True
        if _roles.level_of(open_id) != _roles.STRANGER:
            return True
        if not self.s.allowed_open_ids and not self.s.allowed_chats:
            return True
        return open_id in self.s.allowed_open_ids or chat_id in self.s.allowed_chats

    def _safe_reply(self, msg_id: str, text: str) -> None:
        try:
            self.client.reply_text(msg_id, text)
        except FeishuError as exc:
            log(f"reply failed: {exc}")

    # ---- 工作线程：慢活都放这里，避免堵住长连接心跳
    def _worker_loop(self) -> None:
        while True:
            msg_id, chat_id, open_id, text, others, image_key, mentioned = self.queue.get()
            try:
                self._handle(msg_id, chat_id, open_id, text, others, image_key, mentioned)
            except Exception:
                log("worker error:\n" + traceback.format_exc())
                self._safe_reply(msg_id, "❌ 处理时出现异常，稍后再试。")
            finally:
                self.queue.task_done()

    def _handle(
        self,
        msg_id: str,
        chat_id: str,
        open_id: str,
        text: str,
        others: list[tuple[str, str]] | None = None,
        image_key: str = "",
        mentioned: bool = False,
    ) -> None:
        level = _roles.level_of(open_id)
        chat_group = chat_id in self.s.chat_groups
        if level != _roles.OWNER:
            log(f"  level={level}（{_roles.LABELS.get(level, level)}）")
        if level == _roles.STRANGER and not chat_group:
            self._safe_reply(
                msg_id,
                "我是洪俊男的助手，只跟认识的人聊天。要找他有事，跟我说一声我转达～",
            )
            return

        if text.startswith("/"):
            if level != _roles.OWNER:
                self._refuse_command(msg_id, level)
                return
            self._command(msg_id, chat_id, open_id, text)
            return

        # 名册：@ 到的人直接记住；新面孔再让通讯录反查一下名字
        for name, oid in others or []:
            if _roster.add(oid, name):
                log(f"  roster += {name} ({oid})")
        if open_id and not _roster.name_of(open_id) and open_id not in self._known_ids:
            self._known_ids.add(open_id)

            def learn(oid: str = open_id) -> None:
                name = _roster.ensure_name(self.client, oid)
                if name:
                    log(f"  roster += {name} ({oid}) [from contact]")

            threading.Thread(target=learn, name="roster-learn", daemon=True).start()

        # 同事 / 访客：只能聊天。不走 agent 干活那条路，免得被派活。
        # 闲聊模式的群例外：主人 @ 我 才走正常流程，其他情况（含主人不 @）都只接话
        if chat_group and (level != _roles.OWNER or not mentioned):
            self._group_chat(msg_id, chat_id, open_id, text, level, image_key)
            return

        if level != _roles.OWNER:
            self._guest_chat(msg_id, chat_id, open_id, text, level, image_key)
            return

        # 待确认的代发消息：只认「确认 / 算了」，其他话不动
        if chat_id in self._pending_send:
            bare = text.strip().strip("。.!！~～ ")
            if bare in CANCEL_WORDS or any(bare == w for w in CANCEL_WORDS):
                item = self._pending_send.pop(chat_id, None)
                name = item["name"] if item else "对方"
                self.client.reply_text(msg_id, f"好，那条不发了（给{name}的）。")
                return
            if bare in CONFIRM_WORDS:
                self._confirm_send(msg_id, chat_id)
                return

        # 收到就先在用户那条消息上贴个随机表情，代替"正在处理…"的文本
        self._react(msg_id)

        # 图片消息：先落地成文件，再让 agent 用 read 工具看图
        if image_key:
            path = self._save_incoming_image(msg_id, image_key)
            if not path:
                self._safe_reply(msg_id, "图片下载失败了，再发一次试试？")
                return
            log(f"  image saved -> {path}")
            text = (
                f"主人发来一张图片，已保存到本地：{path}\n"
                "请先用 read 工具打开这张图片仔细看清楚，再用中文回答（描述画面、回答主人的问题）。"
                + (f"\n主人附言：{text}" if text.strip() else "\n主人没有附言，就描述你看到的画面，并指出值得注意的细节。")
            )
            self._run_task(msg_id, chat_id, text, mode="work", others=others or [])
            return

        # 私聊里提到「上次/之前/那个」之类，先在本机日志里捞相关记录塞进提示词
        recall = ""
        if chat_id not in self.s.allowed_chats and any(
            k in text for k in ("上次", "之前", "以前", "记不记得", "那个", "查一下", "找一下记录")
        ):
            try:
                recall = session_log.context_for(text, limit=3)
                if recall:
                    log("  recall from journal: yes")
            except Exception:  # noqa: BLE001
                log("recall failed:\n" + traceback.format_exc())

        # 先判断这条是闲聊还是干活：闲聊限制字数，干活给完整结论
        mode = classify_intent(text)
        log(f"  intent={mode} ({len(text)} 字)")

        # 「找几张 xx 的图」→ 搜图（下载现成图直接发），不交给 agent
        search_q = detect_image_search(text)
        if search_q:
            log(f"  image search -> {search_q[:40]!r}")
            self._cmd_search_image(msg_id, chat_id, search_q, ack=False)
            return

        # 「画一张 xx」直接走免费出图，不交给 agent（agent 会去调 arkcli 报订阅过期）
        image_prompt = detect_image_request(text)
        if image_prompt:
            log(f"  image request -> {image_prompt[:40]!r}")
            self._cmd_draw(msg_id, chat_id, image_prompt, ack=False)
            return

        # 「订个会议室」→ 直接走会议室接口，不交给 agent（agent 没有订房权限）
        try:
            import meeting as _meeting

            if _meeting.looks_like_booking(text) and not detect_schedule(text):
                log(f"  meeting request -> {text[:40]!r}")
                self._cmd_meeting(msg_id, chat_id, text, mode="book")
                return
        except Exception:  # noqa: BLE001
            log("meeting intent check failed:\n" + traceback.format_exc())

        # 「给张芙浩发个消息：…」「转告某某…」→ 本地代发（先预览，等确认）
        sendto = detect_sendto(text)
        if sendto:
            log(f"  sendto request -> {sendto[0]}")
            self._send_to(msg_id, chat_id, sendto[0], sendto[1])
            return

        # 「今晚23:00的时候订周日15:00的11楼会议室」→ 定时任务
        sched = detect_schedule(text)
        if sched:
            log(f"  schedule request -> {sched[0]:%Y-%m-%d %H:%M} / {sched[1][:40]!r}")
            self._create_job(msg_id, chat_id, sched[0], sched[1])
            return

        # 「看看我邮件」「今天有什么会」「网管大家庭群最近说了啥」→ 以我身份读
        per = detect_personal(text)
        if per:
            log(f"  personal request -> {per[0]}")
            self._cmd_personal(msg_id, per[0], *per[1])
            return

        # 文档：链接 → 读正文；「找一下关于 X 的文档」→ 搜
        docreq = detect_doc(text)
        if docreq:
            log(f"  doc request -> {docreq[0]}")
            self._cmd_lark(msg_id, docreq[0], *docreq[1])
            return

        self._run_task(msg_id, chat_id, text, mode=mode, others=others or [], extra=recall)

    # ---- 定时任务
    def _create_job(self, msg_id: str, chat_id: str, fire_at, content: str) -> None:
        """建一条一次性定时任务，回执里说清什么时候、做什么。"""
        now = datetime.now()
        if fire_at <= now:
            self._safe_reply(
                msg_id,
                f"这个时间（{fire_at:%m-%d %H:%M}）已经过去了，换一个吧～\n"
                "格式：/定时 今晚23:00 周日 15:00 11楼 任意会议室",
            )
            return
        try:
            kind = "meeting" if _meeting.looks_like_booking(content) else "agent"
        except Exception:  # noqa: BLE001
            kind = "agent"
        job = _jobs.add(fire_at.timestamp(), content, _roles.owner_id(), kind=kind)
        action = "订会议室" if kind == "meeting" else "办这件事"
        self._safe_reply(
            msg_id,
            f"⏰ 记下了：{_jobs.fmt(job)}\n"
            f"到点我去{action}，结果（成功或失败都）直接发你私聊。\n"
            f"想改就 /取消任务（任务号 {job['id']}），或 /任务 看清单。",
        )

    def _job_lines(self) -> str:
        waiting = _jobs.pending()
        if not waiting:
            return "现在没有待执行的定时任务。"
        rows = [f"{i}. {_jobs.fmt(j)}" for i, j in enumerate(waiting, 1)]
        return "待执行的定时任务：\n" + "\n".join(rows) + "\n\n取消：/取消任务 序号"

    # ---- 同事 / 访客：只能聊天
    def _refuse_command(self, msg_id: str, level: str) -> None:
        """非主人发命令：一律拒绝，但要有人设语气。"""
        if level == _roles.GUEST:
            tip = "我这档只能陪聊，办事得找主人～"
        else:
            tip = "我只会聊天哦，干活得找洪俊男本人～"
        self._safe_reply(msg_id, tip)

    def _state_summary(self) -> str:
        """给同事看的「主人在忙什么」：只说状态，不带内容。"""
        try:
            lines = LOG_FILE.read_text(encoding="utf-8", errors="ignore").splitlines()[-500:]
        except OSError:
            return "不知道主人在干嘛（这边看不到）"

        owner = _roles.owner_id()
        last_ts = 0.0
        last_kind = ""
        for line in lines:
            if f"from={owner}" in line:
                try:
                    last_ts = time.mktime(time.strptime(line[:19], "%Y-%m-%d %H:%M:%S"))
                except (ValueError, TypeError):
                    continue
                last_kind = "chat"
            elif last_ts and "intent=work" in line:
                last_kind = "work"
            elif last_ts and "meeting request" in line:
                last_kind = "meeting"
            elif last_ts and "agent done" in line:
                last_kind = "done"

        if not last_ts:
            return "主人这会儿没在跟我说话"
        gap = time.time() - last_ts
        if gap < 90:
            return "主人刚刚还在跟我说话" + ("（在派活）" if last_kind == "work" else "")
        if gap < 3600:
            minutes = max(1, int(gap // 60))
            if last_kind == "work":
                return f"主人 {minutes} 分钟前在忙一件正事（细节不便说）"
            if last_kind == "meeting":
                return f"主人 {minutes} 分钟前在订会议室"
            return f"主人 {minutes} 分钟前跟我聊过两句"
        hours = int(gap // 3600)
        if hours < 24:
            return f"主人大概 {hours} 小时前出现过，现在应该不在"
        return "主人今天没来找过我"

    def _guest_prompt(
        self, text: str, chat_id: str, level: str, name: str, where: str = "p2p",
        is_owner: bool = False,
    ) -> str:
        """同事级的提示词：同一套人设和语气，但把「办事」这条路堵死。"""
        label = _roles.LABELS.get(level, "同事")
        history = self.history.get(chat_id)
        hist = ""
        if history:
            lines = []
            for user, assistant in history[-3:]:
                lines.append(f"- 对方：{user}")
                lines.append(f"- 你：{assistant}")
            hist = "【最近几轮】\n" + "\n".join(lines) + "\n"
        if is_owner:
            scene = (
                f"【现在的情形】这是一个飞书群，主人（{name}）刚才在群里说了句话，没点你名字。"
                "你顺手接一句就行，群里其他人也看得到。\n"
            )
            rules = (
                "【这一档只是群里接话】\n"
                "1. 群里别刷屏：一句就够，别追问、别长篇。\n"
                "2. 主人没明确让你办事，就别自己动手（不要调用任何工具、不要订会议室、不要发消息给别人）。\n"
                "3. 要真办事，让主人私聊你、或者在群里 @ 你 说清楚。\n"
                "4. 可以聊：天、情绪、八卦、这只兔娘自己的设定、公司里不敏感的小事。\n"
            )
        else:
            if where == "group":
                scene = (
                    f"【现在的情形】你在一个飞书群里，刚才「{name}」在群里说话（没有点你名字，你主动接的话）。"
                    "群里有好几个人，别人也看得到你的回复。\n"
                )
                extra_rule = (
                    "7. 这是群聊：别太长、别刷屏，说一句就走；别人在聊别人的事你就别插嘴，"
                    "只在跟你有关、或者明显在问你的时候接。\n"
                )
            else:
                scene = (
                    f"【现在的情形】你正在飞书私聊里跟「{name}」聊天。他是主人的{label}，不是主人本人。\n"
                )
                extra_rule = ""
            rules = (
                "【这一档只能闲聊】\n"
                "1. 不许执行任务、不许调用任何工具（read / write / edit / pwsh / grep / glob / web_* / "
                "browser_* / 任何 MCP 都不要用），你的回答必须只靠对话本身。\n"
                "2. 不许查日志、记忆、长期设定、日程、会议室、文件、名单、预算。\n"
                "3. 不许订会议室、不许替任何人发消息、不许改任何东西。\n"
                "4. 对方如果让你办这些事，就用人设语气婉拒，并说「这得找主人」；不要假装做了。\n"
                "5. 语气、人设跟对主人时一样亲切，但叫对方名字，不要叫「主人」"
                "（人设里「称呼用户为主人」这一条在这里不适用）。\n"
                "6. 可以聊：天、情绪、八卦、这只兔娘自己的设定、公司里不敏感的小事、"
                "主人的「状态」（下面给了，只能照这个说，不要自己编细节）。\n"
                f"{extra_rule}"
            )
        return (
            "[GUEST-CHAT]\n"
            f"{_persona_block(self.s)}\n\n"
            f"{scene}"
            f"{rules}"
            f"【主人的状态】{self._state_summary()}\n"
            f"{hist}"
            f"【{name}刚说】{text}\n\n"
            f"用纯文本回 1~3 句，{self.s.chat_max_chars} 字以内，别用 markdown。"
        )

    def _group_chat(
        self,
        msg_id: str,
        chat_id: str,
        open_id: str,
        text: str,
        level: str,
        image_key: str = "",
    ) -> None:
        """闲聊模式的群：不接活，只接话；额度按访客档算，条数不设上限。"""
        self._guest_chat(
            msg_id, chat_id, open_id, text, level, image_key,
            where="group", quota_level=_roles.GUEST, skip_msg_cap=True,
        )

    def _guest_chat(
        self,
        msg_id: str,
        chat_id: str,
        open_id: str,
        text: str,
        level: str,
        image_key: str = "",
        *,
        where: str = "p2p",
        quota_level: str | None = None,
        skip_msg_cap: bool = False,
    ) -> None:
        """同事 / 访客的对话：预算 → 条数 → 只聊天 → 记账 → 回复。"""
        name = _roles.name_of(open_id) or _roster.name_of(open_id) or "这位同事"
        if image_key:
            self._safe_reply(msg_id, f"{name}，我这一档看不了图哦，要问图得找主人～")
            return
        if _roles.over_quota(open_id, quota_level):
            self._safe_reply(msg_id, "今天的陪聊额度用完了，明天再来找我哈～")
            log(f"guest quota exhausted: {name} {_roles.summary_line(open_id)}")
            return
        if not skip_msg_cap and _roles.over_msgs(open_id):
            self._safe_reply(msg_id, f"今天聊了 {_roles.GUEST_MSGS_PER_DAY} 条啦，明天继续～")
            return

        self._react(msg_id)
        count = _roles.bump_count(open_id)
        log(f"  guest chat #{count} level={level} name={name} where={where}")
        prompt = self._guest_prompt(
            text, chat_id, level, name, where=where, is_owner=(level == _roles.OWNER)
        )

        # 工具守卫：真调用了工具就说明它在干活，把回答丢掉，改成婉拒
        tools_used: set[str] = set()

        def on_state(state: dict) -> None:
            tool = (state or {}).get("tool") or ""
            if tool:
                tools_used.add(tool)

        usage: dict = {}
        patch = self.s.dsh_eco_patch or self.s.dsh_patch  # 陪聊走省电档，省钱
        try:
            answer = run_agent(
                self.s, prompt, on_state=on_state, usage=usage, patch=patch,
                timeout=min(180, self.s.agent_timeout),
            )
        except Exception:  # noqa: BLE001
            log("guest chat failed:\n" + traceback.format_exc())
            self._safe_reply(msg_id, "我这边卡了一下，等下再说？")
            return

        cost = (usage.get("in", 0) + usage.get("out", 0)) / 1_000_000 * self.s.budget_cost_per_m_tokens
        _roles.spend(open_id, cost)
        log(f"guest cost {cost:.4f} 元 -> {_roles.summary_line(open_id)}"
            f" tools={sorted(tools_used) or '-'}")

        if tools_used:
            log(f"  ⚠ guest 试图用工具 {sorted(tools_used)}，已拦下")
            self._safe_reply(msg_id, f"{name}，这活儿我是真不能接（没有权限），得找主人本人～")
            return

        answer = (answer or "").strip()
        if not answer:
            self._safe_reply(msg_id, "嗯…我没太听懂，再说一遍？")
            return
        answer = self._trim_chat(answer)
        self.history.add(chat_id, text, answer)
        self.client.reply_text(msg_id, answer)

    def _run_task(
        self,
        msg_id: str,
        chat_id: str,
        text: str,
        *,
        mode: str = "work",
        others: list[tuple[str, str]] | None = None,
        extra: str = "",
    ) -> None:
        """真正把活交给 agent：预算闸门 → 拼提示词 → 跑 → 记账 → 回复。"""
        # 预算闸门：到 100% 拒绝，到 80% 切省电档
        level = self.budget.level()
        if level == "blocked":
            self.client.reply_text(
                msg_id,
                f"今天的额度用完了（{self.budget.spent_today():.2f}/{self.budget.daily_cny:.2f} 元）。"
                "明天再聊，或者跟我说一声把月度预算调高。",
            )
            log("blocked by daily budget")
            return
        patch = self.s.dsh_patch if level == "normal" else (self.s.dsh_eco_patch or self.s.dsh_patch)
        if level == "eco":
            log(f"budget at {self.budget.ratio() * 100:.0f}%, using eco patch")

        history = self.history.get(chat_id)
        eco = level == "eco"

        # 会话复用：同一飞书聊天共用一个 DSH 会话；空闲 2h / 太长 就重开
        reused = self.sessions.reusable(chat_id)
        session_id = reused["session_id"] if reused else None
        log(f"  session={'reuse ' + session_id[-8:] if session_id else 'new'}"
            + (f" (turns={reused.get('turns')}, in={reused.get('input_tokens')})" if reused else ""))

        # 复用会话时只发当前这句（人设/规则在上一次已经进过会话），避免重复前置内容
        slim = bool(session_id) and not eco
        digest = "" if session_id else self._group_digest(chat_id)
        if extra:
            digest = (digest + "\n" + extra).strip()
        prompt = build_prompt(
            self.s, text, [] if (eco or session_id) else history, others or [],
            mode=mode, eco=eco, memory_text=self.memory.render(),
            slim=slim, group_digest=digest,
        )

        # 活儿超过 1 分钟就私聊汇报进度：前 5 次每 60s，之后每 600s
        reporter = ProgressReporter(
            self.client,
            self.s.notify_open_id,
            text,
            fast_interval=self.s.progress_fast_sec,
            fast_times=self.s.progress_fast_times,
            slow_interval=self.s.progress_slow_sec,
        )
        reporter.start()
        usage: dict = {}
        session_out: dict = {}
        try:
            answer = run_agent(
                self.s, prompt, on_state=reporter.update, usage=usage,
                patch=patch, session_id=session_id, session_out=session_out,
            )
        finally:
            reporter.stop()

        if session_out.get("reset"):
            # 旧的会话 id 已失效（换过 DSH_HOME / 被清理），把它从映射里摘掉
            log(f"session mapping dropped for {chat_id}")
            self.sessions.drop(chat_id)
        if session_out.get("id"):
            self.sessions.record(
                chat_id, session_out["id"],
                input_tokens=usage.get("in", 0), new=session_out.get("new", False),
            )

        cost = self.budget.record(in_tokens=usage.get("in", 0), out_tokens=usage.get("out", 0))
        log(f"budget +{cost:.4f} 元 (in={usage.get('in',0)} out={usage.get('out',0)})"
            f" -> {self.budget.spent_today():.2f}/{self.budget.daily_cny:.2f} 元")

        answer = self._normalize_mentions(answer, others or [])
        if mode == "chat":
            answer = self._trim_chat(answer)

        self.history.add(chat_id, text, answer)
        self._send_text(msg_id, answer)

        # 交代偏好的句子顺手记成"长期设定"（只记设定，不记话题）
        if should_capture(text) and self.memory.add(text):
            log(f"memory captured: {text[:40]!r}")
            self.client.reply_text(msg_id, f"📌 记进设定了：{text.strip()[:60]}（发 /记忆 可查看）")

    def _group_digest(self, chat_id: str) -> str:
        """私聊里可以参考群里的近期对话（单向：群里永远看不到私聊内容）。"""
        if chat_id in self.s.allowed_chats:
            return ""
        lines: list[str] = []
        for gid in self.s.allowed_chats:
            turns = self.history.get(gid)
            if not turns:
                continue
            for user, answer in turns[-1:]:
                lines.append(f"群里有人：{user[:80]}\n群里（你）回：{answer[:160]}")
        if not lines:
            return ""
        return "【群里最近聊的，私聊里可以参考，但别主动提】\n" + "\n".join(lines)

    def _trim_chat(self, answer: str) -> str:
        """闲聊兜底：模型不听话超长时，按句子边界硬切。"""
        cap = max(self.s.chat_max_chars * 3, 120)
        if len(answer) <= cap:
            return answer
        cut = answer[:cap]
        for sep in ("。", "！", "？", "\n", "；"):
            idx = cut.rfind(sep)
            if idx > cap * 0.5:
                return cut[: idx + 1] + "…"
        return cut + "…"

    @staticmethod
    def _normalize_mentions(text: str, others: list[tuple[str, str]]) -> str:
        """把模型写的 @ 修成飞书能识别的规范形式。

        模型常见的坑：
        * 用中文引号 <at user_id=“ou_xxx”></at>  -> 飞书不认，原样显示
        * 写成 <at user_id="ou_xxx">名字</at>     -> 内层文字要丢掉
        * 只写 @名字（根本没用标签）
        这里统一转成 <at user_id="ou_xxx"></at>；没法确认的人只保留名字，不硬凑标签。
        """
        allowed = {open_id for _, open_id in others}

        def tag_repl(match: re.Match) -> str:
            open_id = match.group("id")
            inner = (match.group("inner") or "").strip()
            if allowed and open_id not in allowed:
                return inner  # 不认识的 id：别发假标签
            return f'<at user_id="{open_id}"></at>'

        tag_re = re.compile(
            r"<\s*at\s+user_id\s*=\s*[^>]*?(?P<id>ou_[0-9a-zA-Z]+)[^>]*>\s*(?P<inner>[^<]*)</\s*at\s*>",
            re.I,
        )
        text = tag_re.sub(tag_repl, text)

        # 兜底：模型只写了 @名字，且这个名字刚好是本次 @ 到的人 -> 换成真标签
        for name, open_id in others:
            if not name:
                continue
            text = re.sub(rf"(?<![>\w])@{re.escape(name)}", f'<at user_id="{open_id}"></at>', text)

        # 别把标签包在代码反引号里，否则飞书按字面显示
        text = re.sub(r"`\s*(<at [^>]+></at>)\s*`", r"\1", text)
        # 同一个 @ 被写了两遍（比如又写标签又写名字）时只留一个
        text = re.sub(r"(<at user_id=\"ou_[0-9a-zA-Z]+\"></at>)(\s*\1)+", r"\1", text)
        return text.strip()

    def _react(self, msg_id: str) -> None:
        emoji = (self.s.react_emoji or "random").strip()
        if emoji.lower() in ("off", "none", "no", "0"):
            return
        if emoji.lower() in ("random", "rand"):
            emoji = random.choice(EMOJI_POOL)
        else:
            emoji = emoji.upper()
        try:
            self.client.add_reaction(msg_id, emoji)
            log(f"reacted {emoji} on {msg_id}")
        except FeishuError as exc:
            log(f"  ⚠ 加表情失败（{emoji}）：{exc.code} {exc.msg}")

    def _send_text(self, msg_id: str, answer: str) -> None:
        """纯文本回复；过长就切段。飞书文本单条上限够大，这里保守切 3500 字。"""
        limit = 3500
        chunks = [answer[i : i + limit] for i in range(0, len(answer), limit)] or [""]
        for chunk in chunks:
            try:
                self.client.reply_text(msg_id, chunk)
            except FeishuError as exc:
                log(f"send chunk failed: {exc}")

    # ---- 斜杠命令
    def _command(self, msg_id: str, chat_id: str, open_id: str, text: str) -> None:
        cmd, _, arg = text.partition(" ")
        cmd = cmd.strip().lower()
        arg = arg.strip()
        if cmd in ("/help", "/?"):
            body = (
                "可用命令：\n"
                "/help        这份帮助\n"
                "/ping        检查桥接是否在线\n"
                "/id          查看当前 chat_id / open_id\n"
                "/reset       清空上下文\n"
                "/memory      长期设定（跨会话，只记偏好不记话题）\n"
                "/干活 <任务>  强制按干活处理（不受闲聊判定影响）\n"
                "/budget      看今天的预算和用量\n"
                "/记录 [日期]  看某天的对话日志（不带日期列出有记录的日期）\n"
                "/查记录 <词>  在日志里搜关键词\n"
                "/画 <描述>    生成图片（如 /画 像素风兔娘）\n"
                "/搜图 <关键词> 联网找图并发过来（如 /搜图 二次元美少女）\n"
                "/订 <一句话>  订会议室（如 /订 周日 15:00 A11 听雨轩 对材料）\n"
                "/会议        看我订过哪些会议室\n"
                "/取消会议 [序号] 退掉一条\n"
                "/授权        授权用你本人身份订会议（会议会进你自己的日历）\n"
                "/发给 名字 内容 帮她转达给别人（如 /发给 张芙浩 明天十点开会）\n"
                "/同事        看名册里有谁\n"
                "/认识 名字 ou_xxx 手动往名册里加人\n"
                "/级别        看分级名单（主人 / 同事 / 访客 / 陌生人）\n"
                "/设级别 名字 档位 [天数] 改档，如 /设级别 张芙浩 访客 3\n"
                "/访客 名字 ou_xxx [天数] 直接设成临时访客\n"
                "/额度 [名字]  看今天各自花了多少\n"
                "/定时 <时间> <做什么> 到点替你办（如 /定时 今晚23:00 订周日15:00的11楼会议室）\n"
                "/任务        看还没执行的定时任务\n"
                "/取消任务 序号 取消一条\n"
                "/日程 [天数]  看我自己日历上的会（如 /日程 3）\n"
                "/群消息 群名 [条数] 看某个群最近在聊什么\n"
                "/搜消息 关键词 在我所有飞书消息里搜\n"
                "/邮件 [数量]  看收件箱最近几封（/读邮件 2 读正文）\n"
                "/群列表      看我加入了哪些群\n"
                "/找文档 关键词 在我能看的飞书文档里搜\n"
                "/文档 <链接或序号> 读这篇文档的正文\n"
                "/身份        看 lark-cli 现在绑的是哪个应用、哪个身份\n\n"
                "其他任何文字都会交给本机 Agent 处理；群里需要 @ 我才会理。\n"
                "发图片给我（私聊直接发；群里先 @ 我再说，2 分钟内发图都算）我能看图。\n"
                "同事/访客私聊我：只能聊天，不能派活（命令一律拒绝）。"
            )
            self.client.reply_text(msg_id, body)
            return
        if cmd == "/ping":
            self.client.reply_text(msg_id, "pong ✅ 桥接在线")
            return
        if cmd == "/id":
            self.client.reply_text(msg_id, f"chat_id: {chat_id}\nopen_id: {open_id}\nmsg_id: {msg_id}")
            return
        if cmd == "/reset":
            self.history.reset(chat_id)
            self.sessions.drop(chat_id)
            self.client.reply_text(msg_id, "✅ 上下文和会话都清空了（长期设定还在，/记忆 可看）")
            return
        if cmd in ("/记录", "/log"):
            day = arg.strip()
            if not day:
                days = session_log.days_with_content()
                body = "有记录的日期：\n" + ("、".join(days) if days else "（还没有）")
                body += "\n\n用法：/记录 2026-11-04 看某天；/查记录 错分 搜关键词"
                self.client.reply_text(msg_id, body)
                return
            text = session_log.show_day(day)
            self._send_text(msg_id, text[:3500] if len(text) > 3500 else text)
            return
        if cmd in ("/查记录", "/查日志", "/search"):
            kw = arg.strip()
            if not kw:
                self.client.reply_text(msg_id, "用法：/查记录 错分")
                return
            self._send_text(msg_id, session_log.search(kw, limit=8)[:3500])
            return
        if cmd in ("/budget", "/预算"):
            self.client.reply_text(msg_id, self.budget.summary())
            return
        if cmd in ("/记忆", "/memory"):
            body = self.memory.render(limit=40)
            self.client.reply_text(
                msg_id,
                ("我记得的设定：\n" + body) if body else "还没有记任何设定。用「/记住 内容」或直接说「以后叫我 xx」来记。",
            )
            return
        if cmd in ("/记住", "/remember"):
            if not arg.strip():
                self.client.reply_text(msg_id, "用法：/记住 以后回答不超过三句话")
                return
            added = self.memory.add(arg.strip())
            self.client.reply_text(
                msg_id, f"📌 已记进设定：{arg.strip()[:60]}" if added else "这条已经记过了。"
            )
            return
        if cmd in ("/忘掉", "/forget"):
            key = arg.strip()
            if not key:
                self.client.reply_text(msg_id, "用法：/忘掉 关键词")
                return
            before = len(self.memory.items)
            self.memory.items = [i for i in self.memory.items if key not in i]
            self.memory._save()
            removed = before - len(self.memory.items)
            self.client.reply_text(msg_id, f"✅ 忘掉 {removed} 条（包含「{key}」）")
            return
        if cmd in ("/清空记忆", "/forgetall"):
            self.memory.clear()
            self.client.reply_text(msg_id, "✅ 长期设定已清空（话题上下文不受影响）")
            return
        if cmd in ("/干活", "/work", "/task"):
            task = arg.strip()
            if not task:
                self.client.reply_text(
                    msg_id,
                    "用法：/干活 <要做什么>\n例如：/干活 把今日top里的错分明细按网点汇总，发我前 10 名",
                )
                return
            self._react(msg_id)
            log(f"  explicit work: {task[:60]!r}")
            self._run_task(msg_id, chat_id, task, mode="work", others=[])
            return
        if cmd in ("/画", "/draw", "/生成图片"):
            self._cmd_draw(msg_id, chat_id, arg)
            return
        if cmd in ("/搜图", "/找图", "/搜图片"):
            self._cmd_search_image(msg_id, chat_id, arg)
            return
        if cmd in ("/会议", "/会议室", "/meeting", "/我的会议"):
            self._cmd_meeting(msg_id, chat_id, arg, mode="list")
            return
        if cmd in ("/订", "/订会议室", "/book"):
            self._cmd_meeting(msg_id, chat_id, arg, mode="book")
            return
        if cmd in ("/取消会议", "/退订", "/取消"):
            self._cmd_meeting(msg_id, chat_id, arg, mode="cancel")
            return
        if cmd in ("/授权", "/auth", "/登录"):
            self._cmd_meeting(msg_id, chat_id, arg, mode="auth")
            return
        if cmd in ("/发给", "/给", "/转告", "/转达", "/发消息"):
            self._cmd_sendto(msg_id, chat_id, arg)
            return
        if cmd in ("/同事", "/名册", "/roster"):
            items = _roster.all_items()
            if not items:
                self.client.reply_text(
                    msg_id,
                    "名册还是空的。等同事给机器人发过消息，或者你说一句「/认识 张芙浩 ou_xxx」我就记下。",
                )
                return
            body = f"我认识 {len(items)} 个人：\n" + "\n".join(f"· {n}" for n, _ in items)
            body += "\n\n用法：/发给 名字 要转达的话"
            self.client.reply_text(msg_id, body)
            return
        if cmd in ("/认识", "/记人"):
            parts = [p for p in re.split(r"[\s:：,，]+", arg.strip()) if p]
            oid = next((p for p in parts if p.lstrip("@").startswith("ou_")), "")
            name = next((p for p in parts if not p.lstrip("@").startswith("ou_")), "")
            if not oid or not name:
                self.client.reply_text(msg_id, "用法：/认识 张芙浩 ou_5e4e7225xxxx\n（open_id 可以在对方私聊我的消息里用 /id 看到）")
                return
            _roster.add(oid.lstrip("@"), name.lstrip("@"))
            self.client.reply_text(msg_id, f"✅ 记住了：{name.lstrip('@')} ↔ {oid.lstrip('@')}")
            return
        if cmd in ("/定时", "/定时任务", "/提醒", "/schedule"):
            txt = arg.strip()
            if not txt:
                self.client.reply_text(
                    msg_id,
                    "用法：/定时 <什么时候> <做什么>\n"
                    "例：/定时 今晚23:00 周日 15:00 11楼 任意一个会议室\n"
                    "　　 /定时 明天9点 提醒我给张芙浩发周报",
                )
                return
            parts = txt.split(None, 1)
            when_text = parts[0]
            content = parts[1].strip() if len(parts) > 1 else ""
            when = _meeting.parse_when(when_text)
            # 「/定时 20261129 8:00:01 预定 20261202 9:30-11:00 11楼无界堂」这种两个时间的写法，
            # 第一个空格切出来的只是一半天，交给 detect_schedule 重新切
            if not content or not when:
                alt = detect_schedule("定时 " + txt)
                if alt:
                    when, content = alt
            if isinstance(when, tuple):
                when = when[0] if when else None
            if not when:
                self.client.reply_text(
                    msg_id,
                    f"没看懂「{when_text}」是什么时候，试试「今晚23:00」「明天9点」「12月5日15:00」。",
                )
                return
            if not content:
                self.client.reply_text(msg_id, "没说要做什么，补一句：/定时 今晚23:00 订周日15:00的11楼会议室")
                return
            self._create_job(msg_id, chat_id, when, content)
            return
        if cmd in ("/任务", "/定时列表", "/jobs"):
            self.client.reply_text(msg_id, self._job_lines())
            return
        if cmd in ("/取消任务", "/删任务", "/取消定时"):
            num = arg.strip()
            if not num.isdigit():
                self.client.reply_text(msg_id, "用法：/取消任务 序号（先用 /任务 看序号）")
                return
            job = _jobs.cancel(int(num))
            if not job:
                self.client.reply_text(msg_id, f"没有第 {num} 条待执行任务，发 /任务 看看。")
                return
            self.client.reply_text(msg_id, f"✅ 取消了：{_jobs.fmt(job)}")
            return
        if cmd in ("/日程", "/agenda", "/今天有什么会"):
            days = 1
            m = re.search(r"(\d{1,2})", arg or "")
            if m:
                days = max(1, min(30, int(m.group(1))))
            self._cmd_personal(msg_id, "agenda", days)
            return
        if cmd in ("/群消息", "/群聊", "/history"):
            parts = [p for p in re.split(r"[\s]+", arg.strip()) if p]
            if not parts:
                self.client.reply_text(msg_id, "用法：/群消息 群名 [条数]\n例：/群消息 网管大家庭 10")
                return
            num = 10
            if parts[-1].isdigit():
                num = max(1, min(50, int(parts[-1])))
                parts = parts[:-1]
            self._cmd_personal(msg_id, "history", " ".join(parts), num)
            return
        if cmd in ("/搜消息", "/搜", "/grep"):
            kw = arg.strip()
            if not kw:
                self.client.reply_text(msg_id, "用法：/搜消息 关键词（在你所有飞书消息里搜）")
                return
            self._cmd_personal(msg_id, "search", kw)
            return
        if cmd in ("/邮件", "/mail", "/收件箱"):
            num = 8
            folder = "INBOX"
            parts = [p for p in re.split(r"[\s]+", arg.strip()) if p]
            for p in parts:
                if p.isdigit():
                    num = max(1, min(20, int(p)))
                elif p in _personal.MAIL_FOLDERS:
                    folder = p
            self._cmd_personal(msg_id, "mail", folder, num)
            return
        if cmd in ("/读邮件", "/readmail", "/看邮件"):
            which = arg.strip()
            if not which:
                self.client.reply_text(msg_id, "用法：/读邮件 2（先发 /邮件 看列表）")
                return
            self._cmd_personal(msg_id, "mailread", which)
            return
        if cmd in ("/群列表", "/我的群"):
            self._cmd_personal(msg_id, "chats")
            return
        if cmd in ("/找文档", "/搜文档", "/docsearch"):
            kw = arg.strip()
            if not kw:
                self.client.reply_text(msg_id, "用法：/找文档 会议纪要")
                return
            self._cmd_lark(msg_id, "docfind", kw)
            return
        if cmd in ("/文档", "/看文档", "/doc"):
            target = arg.strip()
            if not target:
                self.client.reply_text(msg_id, "用法：/文档 <飞书文档链接>\n或先 /找文档 关键词，再用 /文档 2 看第 2 个")
                return
            self._cmd_lark(msg_id, "doc", target)
            return
        if cmd in ("/身份", "/whoami", "/cli"):
            self._cmd_lark(msg_id, "whoami")
            return
        if cmd in ("/级别", "/成员", "/roles"):
            lines = []
            for p in _roles.all_people():
                expire = ""
                if p["expire"]:
                    expire = "，" + time.strftime("%m-%d", time.localtime(p["expire"])) + " 到期"
                lines.append(
                    f"· {p['name']}（{p['label']}{expire}）"
                    f"今天 {p['today']['cny']:.3f} 元 / {p['today']['count']} 条"
                )
            body = (
                "分级名单：\n" + "\n".join(lines) + "\n\n"
                "档位说明：主人=全权限；同事=只闲聊，0.5 元/天；"
                "访客=只闲聊，0.3 元/天且限时；陌生人=只回一句说明。\n"
                "改档：/设级别 名字 同事|访客|陌生人 [天数]\n"
                "额度：/额度 [名字]"
            )
            self.client.reply_text(msg_id, body)
            return
        if cmd in ("/设级别", "/设档"):
            parts = [p for p in re.split(r"[\s:：,，]+", arg.strip()) if p]
            if len(parts) < 2:
                self.client.reply_text(
                    msg_id,
                    "用法：/设级别 张芙浩 同事\n"
                    "      /设级别 某人 访客 3      （3 天后自动失效）\n"
                    "档位：主人 / 同事 / 访客 / 陌生人",
                )
                return
            who = parts[0].lstrip("@")
            word = parts[1]
            days = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
            level = _level_word(word)
            if not level:
                self.client.reply_text(msg_id, f"不认识档位「{word}」，可选：主人 / 同事 / 访客 / 陌生人")
                return
            if who.startswith("ou_"):
                oid, name = who, (_roster.name_of(who) or who)
            else:
                hit = _roster.resolve(who)
                if not hit:
                    self.client.reply_text(msg_id, f"名册里没有「{who}」，先 /认识 {who} ou_xxx 记一下。")
                    return
                name, oid = hit
            if oid == _roles.owner_id():
                self.client.reply_text(msg_id, "主人不能改自己的档位（那会把自己锁在外面）。")
                return
            _roles.set_level(oid, level, name=name, days=days)
            extra = f"，{days} 天后失效" if level == _roles.GUEST and days else ""
            self.client.reply_text(msg_id, f"✅ {name} 现在是「{_roles.LABELS[level]}」{extra}")
            log(f"level set: {name} ({oid}) -> {level}")
            return
        if cmd in ("/访客", "/guest"):
            parts = [p for p in re.split(r"[\s:：,，]+", arg.strip()) if p]
            if len(parts) < 2:
                self.client.reply_text(msg_id, "用法：/访客 某人 ou_xxx [天数]（默认 7 天）")
                return
            oid = next((p for p in parts if p.lstrip("@").startswith("ou_")), "")
            name = next((p for p in parts if not p.lstrip("@").startswith("ou_")), "")
            if not oid:
                self.client.reply_text(msg_id, "需要一个 ou_ 开头的 open_id。")
                return
            digits = [p for p in parts if p.isdigit()]
            days = int(digits[0]) if digits else _roles.GUEST_DAYS
            _roles.set_level(oid.lstrip("@"), _roles.GUEST, name=name.lstrip("@"), days=days)
            self.client.reply_text(
                msg_id,
                f"✅ {name or oid} 设为访客，{days} 天后自动失效（只闲聊，0.3 元/天）",
            )
            return
        if cmd in ("/额度", "/quota"):
            who = arg.strip().lstrip("@")
            if who:
                hit = _roster.resolve(who)
                if not hit:
                    self.client.reply_text(msg_id, f"名册里没有「{who}」。")
                    return
                name, oid = hit
                self.client.reply_text(msg_id, f"{name}：{_roles.summary_line(oid)}")
                return
            lines = [f"· {p['name']}：{_roles.summary_line(p['open_id'])}" for p in _roles.all_people()]
            body = "额度（今天）：\n" + "\n".join(lines)
            self.client.reply_text(msg_id, body)
            return
        self.client.reply_text(msg_id, f"未知命令 {cmd}，发送 /help 查看可用命令。")

    # ---- 代发消息
    def _cmd_sendto(self, msg_id: str, chat_id: str, arg: str) -> None:
        arg = (arg or "").strip()
        if not arg:
            self.client.reply_text(
                msg_id,
                "用法：/发给 张芙浩 明天十点开会\n"
                "也支持「给张芙浩发个消息：明天十点开会」。名字要在名册里，/同事 看有谁。",
            )
            return
        # 允许直接给 open_id
        m = re.match(r"^@?(ou_[0-9A-Za-z]+)\s*[:：,，]?\s*(.*)$", arg, re.S)
        if m:
            self._send_to(msg_id, chat_id, m.group(1), m.group(2).strip())
            return
        parts = re.split(r"[\s:：,，]+", arg, maxsplit=1)
        target = parts[0].lstrip("@")
        content = parts[1].strip() if len(parts) > 1 else ""
        self._send_to(msg_id, chat_id, target, content)

    def _send_to(self, msg_id: str, chat_id: str, target: str, content: str) -> None:
        """准备一条代发消息：先给用户看收件人和内容，确认后才真的发。"""
        if target.startswith("ou_"):
            oid, name = target, (_roster.name_of(target) or target)
        else:
            hit = _roster.resolve(target)
            if not hit:
                cands = _roster.candidates(target)
                if len(cands) > 1:
                    names = "、".join(n for n, _ in cands[:8])
                    self.client.reply_text(msg_id, f"「{target}」对上了好几个人：{names}。说全名吧。")
                else:
                    self.client.reply_text(
                        msg_id,
                        f"名册里没有「{target}」。\n"
                        f"两个办法：① /认识 {target} ou_xxx 记一下；"
                        "② 让对方先给机器人发一句话，我就认得了。",
                    )
                return
            name, oid = hit
        content = (content or "").strip()
        if not content:
            self.client.reply_text(msg_id, f"要跟{name}说什么？")
            return
        if len(content) > 3000:
            content = content[:3000] + "…"
        self._pending_send[chat_id] = {
            "name": name,
            "oid": oid,
            "content": content,
            "ts": time.time(),
        }
        preview = (
            f"📮 准备发给：{name}\n"
            f"open_id：{oid}\n"
            "————————\n"
            f"{content}\n"
            "————————\n"
            f"回复「确认」我就发（{SEND_CONFIRM_SEC // 60} 分钟内有效）；"
            "说「算了」就不发；要改内容就重新 /发给。"
        )
        self.client.reply_text(msg_id, preview)

    def _confirm_send(self, msg_id: str, chat_id: str) -> None:
        """用户回「确认」——把刚才预览的那条真的发出去。"""
        item = self._pending_send.pop(chat_id, None)
        if not item:
            self.client.reply_text(msg_id, "现在没有待确认的消息。")
            return
        if time.time() - item["ts"] > SEND_CONFIRM_SEC:
            self.client.reply_text(msg_id, "那条超时了，重新 /发给 一次吧。")
            return
        name, oid, content = item["name"], item["oid"], item["content"]
        as_user = False
        try:
            if _personal.can_send_as_user(client=self.client):
                _personal.send_as_user(oid, content, cli=self.client)
                as_user = True
            else:
                self.client.send_text(oid, content, id_type="open_id")
        except FeishuError as exc:
            log(f"  sendto failed: {exc}")
            self.client.reply_text(msg_id, f"发给{name}失败了：{exc}")
            return
        who = "（以你本人身份）" if as_user else "（以 MomoBit 身份）"
        log(f"  sendto -> {name} ({oid}) {len(content)} 字 as_user={as_user}")
        head = content if len(content) <= 40 else content[:40] + "…"
        self.client.reply_text(msg_id, f"✅ 已发给{name}{who}：{head}")

    # ---- 会议室
    def _cmd_meeting(self, msg_id: str, chat_id: str, arg: str, *, mode: str = "book") -> None:
        import threading as _threading

        import meeting as _meeting

        if mode == "auth":
            def auth() -> None:
                try:
                    body = _meeting.auth_help()
                except Exception as exc:  # noqa: BLE001
                    log(f"meeting auth failed: {exc}")
                    body = f"生成授权链接失败：{exc}"
                self._send_text(msg_id, body)
            _threading.Thread(target=auth, daemon=True).start()
            return
        if mode == "list":
            def show() -> None:
                try:
                    body = _meeting.listing()
                except Exception as exc:  # noqa: BLE001
                    log(f"meeting list failed: {exc}")
                    body = f"查记录失败：{exc}"
                self._send_text(msg_id, body)
            _threading.Thread(target=show, daemon=True).start()
            return
        if mode == "cancel":
            def drop() -> None:
                try:
                    body = _meeting.handle_text(f"取消 {arg}".strip())
                except Exception as exc:  # noqa: BLE001
                    log(f"meeting cancel failed: {exc}")
                    body = f"取消失败：{exc}"
                self._send_text(msg_id, body)
            _threading.Thread(target=drop, daemon=True).start()
            return
        if not arg:
            self.client.reply_text(
                msg_id,
                "用法：/订 周日 15:00 A11 听雨轩 对材料\n"
                "也可以直接说「帮我订个后天下午三点的会议室，八个人」。",
            )
            return
        self.client.reply_text(msg_id, "📅 收到，我去看看有没有空房间…")

        def work() -> None:
            try:
                when = _meeting.parse_when(arg)
                if when and not _meeting.horizon_ok(when[0]):
                    # 底层规则：11 楼最多提前 3 天。订不到的时段直接排成「开放那一刻」的定时任务
                    opens = _meeting.booking_opens_at(when[0])
                    if opens > datetime.now():
                        self._create_job(msg_id, chat_id, opens, arg)
                        return
                body = _meeting.handle_text(arg, notify=False)
            except Exception as exc:  # noqa: BLE001
                log(f"meeting book failed: {exc}")
                body = f"订会议室出错了：{exc}"
            self._send_text(msg_id, body)

        _threading.Thread(target=work, daemon=True).start()

    # ---- 以我身份的读能力（日程 / 群消息 / 搜消息 / 邮件）
    def _cmd_personal(self, msg_id: str, kind: str, *args) -> None:
        import threading as _threading

        def work() -> None:
            try:
                body = self._personal_reply(kind, *args)
            except Exception as exc:  # noqa: BLE001
                log(f"personal {kind} failed: {exc}")
                body = f"❌ 没办成：{exc}"
            self._send_text(msg_id, body)

        _threading.Thread(target=work, daemon=True).start()

    def _personal_reply(self, kind: str, *args) -> str:
        if not _personal.user_ready():
            return (
                "我现在只能用机器人身份，看不了你本人的东西。\n"
                "发 /授权，我在电脑浏览器里点一下链接，就能用你身份读日程/群消息/邮件了。"
            )
        if kind == "agenda":
            return _personal.agenda_text(int(args[0]))
        if kind == "history":
            return _personal.chat_history_text(str(args[0]), int(args[1]))
        if kind == "search":
            return _personal.search_text(str(args[0]), 10)
        if kind == "mail":
            return _personal.mail_text(str(args[0]), int(args[1]))
        if kind == "mailread":
            return _personal.mail_detail_text(str(args[0]))
        if kind == "chats":
            return _personal.chats_text(40)
        return "（这个我还没学会）"

    # ---- lark-cli（MomoBit 应用 + 我本人身份）的文档能力
    def _cmd_lark(self, msg_id: str, kind: str, *args) -> None:
        import threading as _threading

        def work() -> None:
            try:
                body = self._lark_reply(kind, *args)
            except Exception as exc:  # noqa: BLE001
                log(f"lark {kind} failed: {exc}")
                body = f"❌ 没办成：{exc}"
            self._send_text(msg_id, body)

        _threading.Thread(target=work, daemon=True).start()

    def _lark_reply(self, kind: str, *args) -> str:
        if not _larkcli.available():
            return "这台机器上没装 lark-cli，读文档这条路暂时用不了。"
        if kind == "whoami":
            return _larkcli.identity_text()
        if kind == "docfind":
            return _larkcli.doc_search(str(args[0]), 8)
        if kind == "doc":
            return _larkcli.doc_fetch(str(args[0]))
        return "（这个我还没接）"

    # ---- 出图
    def _cmd_draw(self, msg_id: str, chat_id: str, prompt: str, *, ack: bool = True) -> None:
        if not prompt:
            self.client.reply_text(msg_id, "要画什么呀？用法：/画 一只像素风兔娘，粉色耳朵")
            return
        # 同一时刻只画一张：Pollinations 请求一密就 402，串起来反而更稳
        if self._draw_lock.locked():
            self.client.reply_text(msg_id, "上一张还在画，等它出来我再画下一张～")
            return
        if ack:
            self.client.reply_text(msg_id, "🎨 收到啦，桃桃开始画，稍等一下～")
        import threading as _threading

        def work() -> None:
            with self._draw_lock:
                try:
                    self._draw_once(msg_id, chat_id, prompt)
                except Exception as exc:  # noqa: BLE001
                    log(f"draw failed: {exc}")
                    self._draw_fallback(msg_id, chat_id, prompt, exc)

        _threading.Thread(target=work, daemon=True).start()

    def _draw_once(self, msg_id: str, chat_id: str, prompt: str) -> None:
        proxy = self.s.proxy or imaging.detect_local_proxy()
        if proxy:
            log(f"draw via proxy {proxy}")
        path, engine = imaging.generate_image(
            prompt,
            GEN_DIR,
            prefer=self.s.image_engine,
            openai_key=self.s.openai_key,
            openai_base=self.s.openai_base,
            openai_model=self.s.openai_model,
            sf_key=self.s.sf_key,
            sf_base=self.s.sf_base,
            sf_model=self.s.sf_model,
            size=self.s.image_size,
            proxy=proxy,
        )
        self.client.send_image(chat_id, str(path), id_type="chat_id")
        log(f"image generated via {engine}: {path.name}")

    def _draw_fallback(self, msg_id: str, chat_id: str, prompt: str, exc: Exception) -> None:
        """生成彻底失败时，退一步：找几张相似的现成图片，并说明原因。"""
        try:
            pairs = imaging.search_images(prompt, limit=4)
            paths = imaging.fetch_first(pairs, GEN_DIR / "search", limit=1)
            self.client.send_image(chat_id, str(paths[0]), id_type="chat_id")
            self.client.reply_text(
                msg_id,
                "免费出图服务刚刚拒了这次请求（402 限流），先给你找了张相似的现成图。"
                "过一会儿再让我画通常就好了。",
            )
            log("draw failed -> fell back to image search")
        except Exception as exc2:  # noqa: BLE001
            log(f"draw fallback search failed: {exc2}")
            self.client.reply_text(msg_id, f"画失败、找图也失败了：{str(exc)[:120]}")

    # ---- 搜图
    def _cmd_search_image(self, msg_id: str, chat_id: str, query: str, *, ack: bool = True) -> None:
        if not query:
            self.client.reply_text(msg_id, "要搜什么图？用法：/搜图 二次元美少女")
            return
        if ack:
            self.client.reply_text(msg_id, f"🔍 正在找「{query}」的图…")
        import threading as _threading

        def work() -> None:
            try:
                pairs = imaging.search_images(query, limit=8)
                paths = imaging.fetch_first(pairs, GEN_DIR / "search", limit=self.s.image_count)
                for p in paths:
                    self.client.send_image(chat_id, str(p), id_type="chat_id")
                    time.sleep(0.3)  # 别把 3 张图一口气砸过去
                # 不发链接、不发来源页：图片本身已经发出来了，这里只报个数
                self.client.reply_text(msg_id, f"🖼 给你找了 {len(paths)} 张「{query}」")
                log(f"image search sent {len(paths)} for {query!r}")
            except Exception as exc:  # noqa: BLE001
                log(f"search image failed: {exc}")
                try:
                    self.client.reply_text(
                        msg_id, f"没找到能直接下载的图（{str(exc)[:100]}），换个关键词再试试？"
                    )
                except Exception:  # noqa: BLE001
                    pass

        _threading.Thread(target=work, daemon=True).start()

    # ---- 启动
    def _daily_log_loop(self) -> None:
        """每天 0 点后把当天/昨天的对话写进日志；关机错过就在下次启动补写。"""
        while True:
            now = time.localtime()
            # 下一个 00:05
            next_run = time.mktime((now.tm_year, now.tm_mon, now.tm_mday + 1, 0, 5, 0, 0, 0, -1))
            time.sleep(max(60, next_run - time.time()))
            try:
                written = session_log.catchup(3)
                log(f"daily log written: {written}")
            except Exception:  # noqa: BLE001
                log("daily log failed:\n" + traceback.format_exc())

    def _heartbeat(self) -> None:
        """每 10 分钟写一行心跳，方便事后判断进程是活着还是悄悄死了。"""
        while True:
            time.sleep(600)
            log(f"alive · queue={self.queue.qsize()} · budget={self.budget.spent_today():.2f} 元")
            self._keep_user_token()

    def _keep_user_token(self) -> None:
        """顺手把订会议用的 user_access_token 续上，别让 refresh_token 30 天窗口过期。"""
        try:
            before = (self.client._read_user_cache() or {}).get("refresh_token")
            tok = self.client.user_token()
            after = (self.client._read_user_cache() or {}).get("refresh_token")
            if tok and after and after != before:
                log("user token refreshed（续期成功）")
            elif not tok:
                log("user token 不可用，订会议室会记在机器人日历上（发 /授权 重新授权）")
        except Exception:  # noqa: BLE001
            log("user token keepalive failed:\n" + traceback.format_exc())

    @staticmethod
    def _net_ok(host: str = "open.feishu.cn", port: int = 443, timeout: float = 3.0) -> bool:
        """DNS + TCP 通不通——判断"网是真回来了"没有（休眠唤醒后 DNS 常常还空着）。"""
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError:
            return False
        for family, socktype, proto, _canon, addr in infos[:3]:
            try:
                with socket.socket(family, socktype, proto) as sock:
                    sock.settimeout(timeout)
                    sock.connect(addr)
                return True
            except OSError:
                continue
        return False

    def _wait_network(self, timeout: float = NET_WAIT_SEC, note: str = "") -> bool:
        """最多等 timeout 秒让网络恢复，通了返回 True。"""
        deadline = time.time() + timeout
        waited = 0.0
        while True:
            if self._net_ok():
                if waited:
                    log(f"网络恢复（等了 {waited:.0f}s）{note}")
                return True
            if time.time() >= deadline:
                log(f"等了 {timeout:.0f}s 网络还没通{note}")
                return False
            time.sleep(3)
            waited += 3

    def _job_loop(self) -> None:
        """动态睡眠调度定时任务；会议室任务提前 JOB_PREARM_SEC 唤醒预热，休眠醒来立刻补跑。"""
        while True:
            try:
                self._run_due_jobs()
            except Exception:  # noqa: BLE001
                log("job loop failed:\n" + traceback.format_exc())
            sleep_sec = float(JOB_TICK_SEC)
            try:
                now = time.time()
                with self._active_jobs_lock:
                    active = set(self._active_jobs)
                for job in _jobs.pending():
                    if job.get("id") in active:
                        continue
                    retry_at = float(job.get("retry_at") or 0)
                    if retry_at:
                        target = retry_at
                    else:
                        fire_at = float(job.get("fire_at") or 0)
                        target = fire_at - JOB_PREARM_SEC if job.get("kind") == "meeting" else fire_at
                    sleep_sec = min(sleep_sec, target - now)
                sleep_sec = max(0.2, sleep_sec)
            except Exception:  # noqa: BLE001
                sleep_sec = float(JOB_TICK_SEC)
            before = time.time()
            time.sleep(sleep_sec)
            extra = time.time() - before - sleep_sec
            if extra > 30:
                log(f"定时任务线程多睡了 {extra:.0f}s（电脑休眠/挂起过），醒来立刻补跑")
                try:
                    self._run_due_jobs()
                except Exception:  # noqa: BLE001
                    log("job loop failed (resume):\n" + traceback.format_exc())

    def _run_due_jobs(self) -> None:
        """跑到点的任务；迟到很久的先等网络就绪，多个会议室任务并发预热避免串行误点。"""
        with self._active_jobs_lock:
            due = [j for j in _jobs.due(lead_meeting=JOB_PREARM_SEC) if j.get("id") not in self._active_jobs]
        if not due:
            return
        stale, fresh = [], []
        for job in due:
            (stale if self._stale_job(job) else fresh).append(job)
        if stale:
            log(f"job loop: {len(stale)} 条任务迟到太久（关机/休眠过），直接跳过、不再发请求")
            for job in stale:
                self._run_job(job)
        if not fresh:
            return
        due = fresh
        now = time.time()
        late = [j for j in due if now - float(j.get("fire_at") or 0) > JOB_LATE_SEC]
        if late:
            note = f"（{len(late)} 条任务已过点，最晚的迟到 {max(now - float(j.get('fire_at') or 0) for j in late):.0f}s）"
            log("job loop: 有迟到/补跑任务，先确认网络" + note)
            if not self._wait_network(note=note):
                for job in late:
                    _jobs.defer(job.get("id", ""), NET_RETRY_BASE, "唤醒后网络还没就绪")
                return
        for job in due:
            if job.get("kind") == "meeting":
                jid = job.get("id", "?")
                with self._active_jobs_lock:
                    if jid in self._active_jobs:
                        continue
                    prior_active = len(self._active_jobs)
                    self._active_jobs.add(jid)

                def _run_async(j: dict = job, _jid: str = jid, _prior: int = prior_active) -> None:
                    try:
                        # 同批多时段抢房时错开预热 4s，避免预建空日程阶段撞限流；实际发枪仍按各自 fire_at 同步
                        if _prior > 0 and (float(j.get("fire_at") or 0) - time.time()) > 12:
                            delay = min(6.0, 4.0 * _prior)
                            log(f"job {_jid} 并发预热错峰等待 {delay:.1f}s（已有 {_prior} 条在跑）")
                            time.sleep(delay)
                        self._run_job(j)
                    except Exception:  # noqa: BLE001
                        log(f"async job {_jid} failed:\n" + traceback.format_exc())
                    finally:
                        with self._active_jobs_lock:
                            self._active_jobs.discard(_jid)

                threading.Thread(target=_run_async, name=f"job-{jid}", daemon=True).start()
            else:
                self._run_job(job)

    def _notify_job(self, job: dict, body: str, ok: bool | None = True) -> None:
        """把任务结果发回给主人。ok=None 表示中间态（比如"还在等网络重试"）。"""
        text = job.get("text", "")
        if ok is None:
            head = f"⏰ 定时任务（{text}）\n"
        elif ok:
            head = f"⏰ 定时任务到点了（{text}）\n"
        else:
            head = f"⏰ 定时任务没做成（{text}）\n"
        target = job.get("chat") or self.s.notify_open_id
        try:
            self.client.send_text(target, head + body, id_type="open_id")
        except Exception:  # noqa: BLE001
            log("job notify failed:\n" + traceback.format_exc())

    @staticmethod
    def _stale_job(job: dict) -> str:
        """这条任务是不是迟到太久（关机/休眠好几天）？是就返回说明，空串表示还能办。

        迟到太久最要命的是"明天 9:00"这种相对写法会被按现在重新解释，
        一不小心就订到别的日子，所以宁可不动、先问主人。
        """
        fire_at = float(job.get("fire_at") or 0)
        if not fire_at:
            return ""
        late = time.time() - fire_at
        if late <= JOB_STALE_HOURS * 3600:
            return ""
        if job.get("kind") == "meeting" and has_absolute_date(job.get("text", "")):
            # 绝对日期不会订错日子，迟到多久都按原样办（"等开放"那种任务就靠这个），
            # 真错过了由 _missed_meeting 拦。
            return ""
        fired = time.strftime("%m-%d %H:%M", time.localtime(fire_at))
        msg = (
            f"⏭ 这条没执行：它本该在 {fired} 跑，现在 {time.strftime('%m-%d %H:%M')}，"
            f"迟到了 {late / 3600:.1f} 小时（电脑关机/睡了很久）。"
        )
        try:
            when = _meeting.parse_when(job.get("text", ""))
        except Exception:  # noqa: BLE001
            when = None
        if when:
            msg += (
                f"\n按原话现在会被理解成 {when[0]:%m-%d %H:%M}-{when[1]:%H:%M}，"
                "很可能已经不是你要的那天了，所以我没动。"
            )
        msg += "\n还要办就重新发一句「/定时 <时间> <要做的事>」；不用了就不用理我。"
        return msg

    @staticmethod
    def _missed_meeting(job: dict) -> str:
        """到点时会议已经开始了？是就返回"错过了"的说明，空串表示还能订、照常订。"""
        try:
            when = _meeting.parse_when(job.get("text", ""))
        except Exception:  # noqa: BLE001
            return ""
        if not when:
            return ""
        start, end = when
        now = datetime.now()
        if now < start + timedelta(seconds=JOB_START_GRACE_SEC):
            return ""
        return (
            f"⏭ 这条没执行，直接算错过了：会议是 {start:%m-%d %H:%M}-{end:%H:%M}，"
            f"现在 {now:%m-%d %H:%M}，开会时间已经到了（电脑睡过头 / 网络一直没回来）。\n"
            "要改期就回一句「订 12-03 10:00 11楼 无界堂」这样，我按新时间重新排一条；"
            "不用了就不用理我。"
        )

    def _run_job(self, job: dict) -> None:
        """执行一条定时任务，然后把结果发回给主人。"""
        jid = job.get("id", "?")
        text = job.get("text", "")
        attempts = int(job.get("attempts") or 0)
        stale = self._stale_job(job)
        if stale:
            log(f"job {jid} 跳过了（迟到太久）：{text}")
            _jobs.mark(jid, False, stale)
            self._notify_job(job, stale, ok=False)
            return
        if job.get("kind") == "meeting":
            missed = self._missed_meeting(job)
            if missed:
                log(f"job {jid} 跳过了（会议已经开始了）：{text}")
                _jobs.mark(jid, False, missed)
                self._notify_job(job, missed, ok=False)
                return
        log(f"job {jid} firing: {text}（第 {attempts + 1} 次）")
        ok, result = False, ""
        try:
            if job.get("kind") == "meeting":
                result = _meeting.handle_text(
                    text,
                    fire_at=float(job.get("fire_at") or 0) or None,
                    notify=False,
                )
            else:
                result = run_agent(self.s, build_prompt(
                    self.s, text, [], [], mode="work",
                    eco=self.budget.ratio() >= 0.8, memory_text=self.memory.render()
                )) or ""
            ok = bool(result) and not result.startswith("❌") and not result.startswith("失败了")
        except Exception:  # noqa: BLE001
            result = "失败了：" + traceback.format_exc().splitlines()[-1]
        if not ok and is_network_error(result) and attempts < NET_RETRY_LIMIT:
            delay = min(NET_RETRY_BASE * (attempts + 1), NET_RETRY_MAX)
            _jobs.defer(jid, delay, result)
            log(f"job {jid} 网络没就绪，{delay}s 后重试（已试 {attempts + 1} 次）：{result}")
            if attempts == 0:
                self._notify_job(
                    job,
                    f"网络还没就绪，{delay} 秒后自动重试，成功后我会再告你一声。\n{result}",
                    ok=None,
                )
            return
        _jobs.mark(jid, ok, result)
        self._notify_job(job, result, ok=ok)
        log(f"job {jid} done ok={ok}")

    def start(self) -> None:
        self.worker.start()
        threading.Thread(target=self._heartbeat, name="heartbeat", daemon=True).start()
        threading.Thread(target=self._job_loop, name="jobs", daemon=True).start()

        def _catchup() -> None:
            """补写错过的日志（比如 0 点关机）。放后台跑，别拖慢长连接建立。"""
            try:
                written = session_log.catchup(2)
                log(f"log catchup: {written or '（无新内容）'}")
            except Exception:  # noqa: BLE001
                log("log catchup failed:\n" + traceback.format_exc())

        threading.Thread(target=_catchup, name="log-catchup", daemon=True).start()
        threading.Thread(target=self._daily_log_loop, name="daily-log", daemon=True).start()

        def _harvest_roster() -> None:
            """从历史日志里认出过的人，补进名册（只跑一次，4 秒左右）。"""
            try:
                added = _roster.harvest(self.client)
                log(f"roster harvest: +{added}（现有 {len(_roster.all_items())} 人）")
            except Exception:  # noqa: BLE001
                log("roster harvest failed:\n" + traceback.format_exc())

        threading.Thread(target=_harvest_roster, name="roster-harvest", daemon=True).start()
        builder = lark.EventDispatcherHandler.builder("", "").register_p2_im_message_receive_v1(self.on_message)
        # 应用如果还订阅了表情回复等事件，SDK 会对未注册的处理器刷 ERROR 日志；这里挂个空处理器
        for name in (
            "register_p2_im_message_reaction_created_v1",
            "register_p2_im_message_reaction_deleted_v1",
            "register_p2_im_message_recalled_v1",
        ):
            register = getattr(builder, name, None)
            if register is not None:
                try:
                    register(lambda data: None)
                except Exception:  # noqa: BLE001
                    pass
        handler = builder.build()
        log(f"bot open_id = {self.bot_open_id or '(unknown)'}；群里只在被 @ 时回应"
            + (f"（闲聊模式群：{', '.join(sorted(self.s.chat_groups))}）" if self.s.chat_groups else ""))
        # 长连接会自己重连，但 SDK 偶尔会直接把 start() 返回或抛错；这里兜住，绝不让进程静默退出
        attempt = 0
        while True:
            attempt += 1
            try:
                ws = lark.ws.Client(
                    self.s.app_id,
                    self.s.app_secret,
                    event_handler=handler,
                    log_level=lark.LogLevel.INFO,
                )
                log(f"connecting long connection ... (#{attempt})")
                ws.start()  # 正常情况一直阻塞
                log("ws.start() 返回了（连接被关闭），5 秒后重连")
            except Exception:  # noqa: BLE001
                log("ws 异常退出：\n" + traceback.format_exc())
            time.sleep(5)


# ------------------------------------------------------------------ 入口
def _probe_writable(path: Path) -> str:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / f".probe-{os.getpid()}.tmp"
        probe.write_text("x", encoding="utf-8")
        probe.unlink()
        return "可写"
    except OSError as exc:
        return f"不可写（{exc.__class__.__name__}: {getattr(exc, 'winerror', exc.errno)}）"


def cmd_doctor(settings: Settings) -> int:
    """体检：锁文件 / ACL / 子进程 / agent 启动，四层分别验证。"""
    problems: list[str] = []
    temp = Path(os.environ.get("TEMP", "."))
    lock_dir = temp / "dsh-acl-locks"
    real_home = Path(os.environ.get("USERPROFILE", ".")) / ".dsh"

    print("① 关键目录")
    for label, path in (
        ("TEMP", temp),
        ("dsh-acl-locks", lock_dir),
        ("~/.dsh", real_home),
        ("agent DSH_HOME", Path(settings.dsh_home) if settings.dsh_home else real_home),
    ):
        if path is None:
            print(f"   {label:<16} 未配置")
            continue
        state = _probe_writable(path)
        print(f"   {label:<16} {path}  -> {state}")
        if "不可写" in state:
            problems.append(f"{label} 不可写：{path}")

    print("② 沙箱锁文件")
    if lock_dir.is_dir():
        locks = list(lock_dir.glob("*.lock"))
        print(f"   共 {len(locks)} 个 .lock")
        for lock in locks:
            try:
                with open(lock, "r+b"):
                    print(f"   {lock.name:<24} 未占用（陈旧锁，可删）")
            except OSError as exc:
                print(f"   {lock.name:<24} 被占用/无权打开（{exc.__class__.__name__}）")
                problems.append(f"锁文件不可访问：{lock.name}")
    else:
        print("   目录不存在（首次运行时才会创建）")

    print("③ 子进程")
    try:
        proc = subprocess.run(
            ["cmd", "/c", "echo child-ok"],
            capture_output=True,
            timeout=20,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        text = proc.stdout.decode("utf-8", "replace").strip()
        print(f"   cmd.exe -> rc={proc.returncode} out={text!r}")
        if "child-ok" not in text:
            problems.append("cmd.exe 子进程输出异常")
    except Exception as exc:  # noqa: BLE001
        print(f"   cmd.exe -> 失败：{exc}")
        problems.append("无法拉起子进程")

    print("④ agent 启动（dsh headless --help）")
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    if settings.dsh_home:
        ensure_bridge_home(settings.dsh_home)
        env["DSH_HOME"] = settings.dsh_home
    started = time.time()
    proc = _spawn([settings.dsh_cli, "headless", "--help"], "", settings.workdir, env, 120, getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if isinstance(proc, str):
        print(f"   -> {proc}")
        problems.append("dsh 可执行文件不可用")
    else:
        err = proc.stderr.decode("utf-8", "replace").strip()
        print(f"   rc={proc.returncode} 用时 {time.time() - started:.1f}s")
        if proc.returncode != 0:
            tail = [line for line in err.splitlines() if line.strip()][-4:]
            print("   错误：" + " | ".join(tail))
            if any(m in err for m in TRANSIENT_MARKERS):
                problems.append("agent 启动被 ACL/锁文件拒绝（清理 %TEMP%\\dsh-acl-locks 后重启 DSH）")
            else:
                problems.append("agent 启动失败")

    print()
    if problems:
        print("发现问题：")
        for item in problems:
            print(f"  - {item}")
        return 4
    print("✅ 四层都正常")
    return 0


def cmd_self_test(settings: Settings) -> int:
    ok = True
    try:
        client = FeishuClient(settings.app_id, settings.app_secret)
        bot = client.bot_info()
        print(f"① 凭证 OK：{bot.get('app_name')}（activate_status={bot.get('activate_status')}）")
    except FeishuError as exc:
        print(f"① 凭证失败：{exc}")
        return 2

    print("② 正在尝试建立长连接（10 秒内应有 connected 日志）…")
    got: list[str] = []

    def handler(data: P2ImMessageReceiveV1) -> None:
        got.append(data.event.message.message_id)

    try:
        ws = lark.ws.Client(
            settings.app_id,
            settings.app_secret,
            event_handler=lark.EventDispatcherHandler.builder("", "")
            .register_p2_im_message_receive_v1(handler)
            .build(),
            log_level=lark.LogLevel.DEBUG,
        )
        t = threading.Thread(target=ws.start, daemon=True)
        t.start()
        time.sleep(10)
        print("② 长连接建立成功（若上面出现 connected 日志）。")
        print("   注意：能否收到消息还取决于开放平台是否订阅了 im.message.receive_v1。")
    except Exception as exc:
        ok = False
        print(f"② 长连接失败：{exc}")
        print("   常见原因：应用未开启『使用长连接接收事件』，或 App ID/Secret 不匹配。")
    return 0 if ok else 3


def cmd_ask(settings: Settings, text: str) -> int:
    mode = classify_intent(text)
    print(f"调用本地 agent … intent={mode}（首次启动约 3-10 秒）")
    answer = run_agent(settings, build_prompt(settings, text, [], mode=mode))
    print("-" * 60)
    print(answer)
    print("-" * 60)
    return 0


_SINGLETON_PORT = 47653
_single_socket: socket.socket | None = None


def _acquire_singleton() -> bool:
    """同一个 127.0.0.1 端口只能被一个桥接实例占住，防止重复连接导致双回复。"""
    global _single_socket
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
    try:
        sock.bind(("127.0.0.1", _SINGLETON_PORT))
        sock.listen(1)
    except OSError:
        sock.close()
        return False
    _single_socket = sock  # 持有引用，进程活着就一直占着
    return True


def main(argv: list[str]) -> int:
    if sys.platform == "win32":  # 避免 cmd/PowerShell 里中文变乱码
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass
    ap = argparse.ArgumentParser(description="飞书 ↔ DSH Agent 桥接")
    ap.add_argument("--self-test", action="store_true", help="验证凭证与长连接")
    ap.add_argument("--doctor", action="store_true", help="体检：锁文件 / ACL / 子进程 / agent 启动")
    ap.add_argument("--ask", metavar="TEXT", help="只跑一次本地 agent，验证链路")
    args = ap.parse_args(argv)

    settings = Settings.load()
    if not settings.app_id or not settings.app_secret:
        print("缺少 APP_ID / APP_SECRET", file=sys.stderr)
        return 2
    ensure_bridge_home(settings.dsh_home)
    if args.doctor:
        return cmd_doctor(settings)
    if args.self_test:
        return cmd_self_test(settings)
    if args.ask:
        return cmd_ask(settings, args.ask)

    log(f"bridge starting (mode={settings.mode}, workdir={settings.workdir})")
    if not _acquire_singleton():
        log("已有桥接实例在跑（端口 47653 被占用），本次退出")
        print("already running")
        return 0
    Bridge(settings).start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
