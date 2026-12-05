"""飞书用户身份授权（一次性）。

作用：拿到属于**你本人**的 user_access_token，之后订会议室就建在你自己的日历上，
你是组织者，会议里能看到你自己、改时间、取消都在你熟悉的界面里。

用法：
    C:\\Python314\\python.exe oauth.py            # 起本地回调服务并打印授权链接
    C:\\Python314\\python.exe oauth.py --status   # 看现在授权状态
    C:\\Python314\\python.exe oauth.py --url      # 只打印授权链接

重定向地址：http://127.0.0.1:8789/callback（必须与开放平台「安全设置 → 重定向 URL」一致）
"""

from __future__ import annotations

import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from feishu_client import FeishuClient, FeishuError, load_env

HOST = "127.0.0.1"
PORT = 8789  # 必须与开放平台「安全设置 → 重定向 URL」里登记的一致
REDIRECT_URI = f"http://127.0.0.1:{PORT}/callback"
HERE = Path(__file__).resolve().parent


class Handler(BaseHTTPRequestHandler):
    cli: FeishuClient
    done: threading.Event

    def log_message(self, fmt: str, *args) -> None:  # 静音默认访问日志
        pass

    def _reply(self, status: int, title: str, body: str) -> None:
        html = (
            "<!doctype html><meta charset='utf-8'>"
            f"<title>{title}</title>"
            "<body style=\"font-family:-apple-system,'Segoe UI',sans-serif;padding:40px;line-height:1.7\">"
            f"<h2>{title}</h2><p>{body}</p></body>"
        ).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        code = (qs.get("code") or [""])[0]
        err = (qs.get("error") or [""])[0]
        if not code and not err:
            self._reply(404, "404", "这个地址只用来接收飞书授权回调（需要带 code 参数）。")
            return
        if err:
            # 注意：这里**不能** done.set()，否则一次失败的探测就会把等待中的服务带走
            self._reply(400, "授权失败", f"飞书返回错误：{err}<br>{qs.get('error_description', [''])[0]}")
            return
        try:
            data = self.cli.exchange_code(code, REDIRECT_URI)
        except FeishuError as exc:
            self._reply(
                500,
                "换取 token 失败",
                f"{exc}<br><br>多半是重定向 URL 没配成 {REDIRECT_URI}，或权限没开。",
            )
            self.done.set()
            return
        self._reply(
            200,
            "✅ 授权成功",
            "MomoBit 现在可以用你的身份订会议室了，这个页面可以关掉。<br>"
            f"已获得的权限：{data.get('scope') or ''}",
        )
        self.done.set()


def show_status(cli: FeishuClient) -> int:
    cached = cli._read_user_cache()
    if not cached:
        print("还没授权。运行 `python oauth.py` 拿授权链接。")
        return 1
    left = int(float(cached.get("expire_at", 0)) - time.time())
    refresh_left = int((float(cached.get("refresh_expire_at", 0)) - time.time()) / 86400)
    ok = cli.user_authorized()
    print(f"授权状态：{'有效 ✅' if ok else '失效（需要重新授权）❌'}")
    print(f"access_token 剩余 {max(left, 0)} 秒；refresh_token 还剩约 {max(refresh_left, 0)} 天")
    print(f"权限：{cached.get('scope') or '（未知）'}")
    return 0 if ok else 2


def _fix_stdio() -> None:
    """pythonw / CREATE_NO_WINDOW 下没有真正的控制台，输出统一改写到 UTF-8 日志文件。

    以前只在 sys.stdout is None 时才改写，结果「有句柄但编码是 GBK」的情况会
    在 print emoji 时抛 UnicodeEncodeError（'gbk' codec can't encode '\\u2705'），
    把等待回调的进程直接带走。所以现在只要不是交互终端，就一律写日志。
    """
    need_file = sys.stdout is None or sys.stderr is None
    if not need_file:
        try:
            need_file = not sys.stdout.isatty()
        except Exception:  # noqa: BLE001
            need_file = True
    if need_file:
        try:
            (HERE / ".cache").mkdir(parents=True, exist_ok=True)
            handle = open(HERE / ".cache" / "oauth.log", "a", encoding="utf-8", buffering=1)
            sys.stdout = sys.stderr = handle
            return
        except OSError:
            pass
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass


def main(argv: list[str]) -> int:
    _fix_stdio()
    load_env()
    cli = FeishuClient.from_env()
    if "--status" in argv:
        return show_status(cli)
    url = cli.oauth_url(REDIRECT_URI)
    print("授权链接（在浏览器里打开，用你的飞书账号同意）：\n")
    print(url)
    print(f"\n回调地址必须已在开放平台登记：{REDIRECT_URI}")
    if "--url" in argv:
        return 0
    print("\n等待回调…（Ctrl+C 结束）\n", flush=True)

    Handler.cli = cli
    Handler.done = threading.Event()
    server = HTTPServer((HOST, PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for _ in range(3600):  # 最多等 1 小时
            if Handler.done.wait(1):
                break
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
    if Handler.done.is_set():
        return show_status(cli)
    print("等了 1 小时没有拿到回调，链接可能过期了，重跑一次。")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
