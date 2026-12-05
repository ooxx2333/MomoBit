"""飞书（Lark）自建应用最小客户端。

只依赖标准库，覆盖本项目需要的全部能力：

* tenant_access_token 获取与缓存（内存 + 磁盘，过期前 5 分钟自动续期）
* 发送文本 / 富文本卡片（lark_md）/ 文件 / 图片
* 上传文件、上传图片
* 列出机器人所在群、查群成员、按手机号或邮箱换 open_id
* 统一错误：``FeishuError``（带飞书 code / msg / 原始响应）

环境变量（或同目录 ``.env``）：
    APP_ID            应用 App ID
    APP_SECRET        应用 App Secret

用法::

    from feishu_client import FeishuClient
    cli = FeishuClient.from_env()
    cli.send_text("ou_xxx", "你好")
    cli.send_markdown_card("ou_xxx", "通知", "**加粗** 与 [链接](https://open.feishu.cn)")
"""

from __future__ import annotations

import json
import mimetypes
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

BASE_URL = "https://open.feishu.cn"
AUTH_URL = "https://accounts.feishu.cn"
_HERE = Path(__file__).resolve().parent
_TOKEN_CACHE = _HERE / ".cache" / "token.json"
_USER_TOKEN_CACHE = _HERE / ".cache" / "user_token.json"
DEFAULT_SCOPE = " ".join(
    [
        # 日历
        "calendar:calendar",
        "calendar:calendar.event:read",
        "calendar:calendar.event:create",
        "calendar:calendar.event:update",
        # 邮箱（只读）
        "mail:user_mailbox:readonly",
        "mail:user_mailbox.message:readonly",
        "mail:user_mailbox.message.subject:read",
        "mail:user_mailbox.message.body:read",
        # 消息：以我身份读群/私聊、搜索历史
        "im:message:readonly",
        "im:message.group_msg:get_as_user",
        "im:message.p2p_msg:get_as_user",
        "im:message.send_as_user",
        "im:chat:read",
        "im:chat:readonly",
        "im:chat.members:read",
        "search:message",
        # 云文档
        "docx:document:readonly",
        "docx:document:create",
        "docx:document:write_only",
        "drive:drive.metadata:readonly",
        "drive:file:download",
        "wiki:node:read",
        "wiki:space:read",
        # 电子表格
        "sheets:spreadsheet:read",
        "sheets:spreadsheet.meta:read",
        # 多维表格
        "base:app:read",
        "base:table:read",
        "base:record:read",
        "base:view:read",
        "base:field:read",
        # 任务
        "task:task:read",
        "task:tasklist:read",
        # 妙记 / 会议纪要
        "minutes:minutes.basic:read",
        "minutes:minutes.artifacts:read",
        "minutes:minutes.search:read",
        # 通讯录
        "contact:user.base:readonly",
        "contact:user:search",
        "offline_access",
    ]
)


class FeishuError(Exception):
    """飞书接口返回非 0 code，或网络层失败。"""

    def __init__(self, code: int | str, msg: str, *, path: str = "", payload=None):
        super().__init__(f"[{code}] {msg}" + (f" ({path})" if path else ""))
        self.code = code
        self.msg = msg
        self.path = path
        self.payload = payload


def load_env(path: str | os.PathLike = _HERE / ".env") -> dict:
    """读取 KEY=VALUE 形式的 .env（不覆盖已存在的环境变量）。"""
    values: dict[str, str] = {}
    p = Path(path)
    if p.is_file():
        for raw in p.read_text(encoding="utf-8-sig").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            values[key.strip()] = val.strip().strip('"').strip("'")
    for key, val in values.items():
        os.environ.setdefault(key, val)
    return values


class FeishuClient:
    def __init__(self, app_id: str, app_secret: str, base_url: str = BASE_URL):
        self.app_id = app_id
        self.app_secret = app_secret
        self.base_url = base_url.rstrip("/")
        self._token: str | None = None
        self._token_expire_at: float = 0.0

    # ---------------------------------------------------------------- 构造
    @classmethod
    def from_env(cls, env_path: str | os.PathLike | None = None) -> "FeishuClient":
        load_env(env_path or _HERE / ".env")
        app_id = os.environ.get("APP_ID") or os.environ.get("FEISHU_APP_ID")
        app_secret = os.environ.get("APP_SECRET") or os.environ.get("FEISHU_APP_SECRET")
        if not app_id or not app_secret:
            raise FeishuError("CONFIG", "缺少 APP_ID / APP_SECRET，请检查 .env")
        return cls(app_id, app_secret)

    # ---------------------------------------------------------------- 令牌
    def tenant_token(self, *, force: bool = False) -> str:
        now = time.time()
        if not force and self._token and now < self._token_expire_at:
            return self._token

        cached = self._read_token_cache()
        if not force and cached and now < cached[1]:
            self._token, self._token_expire_at = cached
            return self._token

        resp = self._raw(
            "POST",
            "/open-apis/auth/v3/tenant_access_token/internal",
            body={"app_id": self.app_id, "app_secret": self.app_secret},
            auth=False,
        )
        if resp.get("code") != 0:
            raise FeishuError(resp.get("code"), resp.get("msg", "获取 token 失败"), path="tenant_access_token", payload=resp)
        token = resp["tenant_access_token"]
        ttl = int(resp.get("expire", 7200))
        self._token = token
        self._token_expire_at = now + max(60, ttl - 300)
        self._write_token_cache(token, self._token_expire_at)
        return token

    def _read_token_cache(self):
        try:
            data = json.loads(_TOKEN_CACHE.read_text(encoding="utf-8"))
        except Exception:
            return None
        if data.get("app_id") != self.app_id:
            return None
        exp = float(data.get("expire_at", 0))
        if exp - time.time() < 60:
            return None
        return data["token"], exp

    def _write_token_cache(self, token: str, expire_at: float) -> None:
        try:
            _TOKEN_CACHE.parent.mkdir(parents=True, exist_ok=True)
            _TOKEN_CACHE.write_text(
                json.dumps({"app_id": self.app_id, "token": token, "expire_at": expire_at}),
                encoding="utf-8",
            )
        except OSError:
            pass  # 缓存只是加速，失败不影响功能

    # ------------------------------------------------------------ 用户令牌
    def _read_user_cache(self) -> dict | None:
        try:
            data = json.loads(_USER_TOKEN_CACHE.read_text(encoding="utf-8"))
        except Exception:
            return None
        if data.get("app_id") != self.app_id:
            return None
        return data

    def _write_user_cache(self, data: dict) -> None:
        data = dict(data)
        data["app_id"] = self.app_id
        try:
            _USER_TOKEN_CACHE.parent.mkdir(parents=True, exist_ok=True)
            _USER_TOKEN_CACHE.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass  # 缓存失败不影响本次使用

    def oauth_url(self, redirect_uri: str, *, scope: str = DEFAULT_SCOPE, state: str = "momobit") -> str:
        """拼授权链接，用户在浏览器里点开并同意后回调 redirect_uri?code=..."""
        params = {
            "client_id": self.app_id,
            "redirect_uri": redirect_uri,
            "scope": scope,
            "state": state,
        }
        return AUTH_URL + "/open-apis/authen/v1/authorize?" + urllib.parse.urlencode(params)

    def _store_user_token(self, resp: dict) -> dict:
        code = resp.get("code", 0)
        if code not in (0, None):
            raise FeishuError(
                code,
                resp.get("error_description") or resp.get("msg") or "换取用户 token 失败",
                path="authen/v2/oauth/token",
                payload=resp,
            )
        body = resp.get("data") or resp
        access = body.get("access_token")
        if not access:
            raise FeishuError("OAUTH", f"响应里没有 access_token：{str(resp)[:200]}", path="authen/v2/oauth/token")
        now = time.time()
        data = {
            "access_token": access,
            "refresh_token": body.get("refresh_token") or "",
            "expire_at": now + max(120, int(body.get("expires_in") or 7200) - 120),
            "refresh_expire_at": now + int(body.get("refresh_token_expires_in") or 30 * 86400),
            "scope": body.get("scope") or "",
            "saved_at": now,
        }
        self._user = data
        self._write_user_cache(data)
        return data

    def exchange_code(self, code: str, redirect_uri: str) -> dict:
        """授权码换用户 token（v2 OAuth）。"""
        resp = self._raw(
            "POST",
            "/open-apis/authen/v2/oauth/token",
            body={
                "grant_type": "authorization_code",
                "client_id": self.app_id,
                "client_secret": self.app_secret,
                "code": code,
                "redirect_uri": redirect_uri,
            },
            auth=False,
        )
        return self._store_user_token(resp)

    def user_token(self, *, force: bool = False) -> str | None:
        """当前可用的 user_access_token；没有授权 / 刷新失败返回 None。"""
        if not force:
            cached = getattr(self, "_user", None) or self._read_user_cache()
            if cached and time.time() < float(cached.get("expire_at") or 0):
                self._user = cached
                return cached["access_token"]
        cached = self._read_user_cache()
        if not cached or not cached.get("refresh_token"):
            return None
        if time.time() >= float(cached.get("refresh_expire_at") or 0):
            return None
        resp = self._raw(
            "POST",
            "/open-apis/authen/v2/oauth/token",
            body={
                "grant_type": "refresh_token",
                "client_id": self.app_id,
                "client_secret": self.app_secret,
                "refresh_token": cached["refresh_token"],
            },
            auth=False,
        )
        try:
            return self._store_user_token(resp)["access_token"]
        except FeishuError:
            return None

    def user_authorized(self) -> bool:
        return bool(self.user_token())

    def _call_user(self, method: str, path: str, *, body=None, params=None, files=None, refresh=True):
        """用用户身份调接口（会议建在用户自己的日历上，用户就是组织者）。"""
        token = self.user_token()
        if not token:
            raise FeishuError("NO_USER_TOKEN", "还没有用户授权，先运行 oauth.py", path=path)
        payload = self._raw(method, path, body=body, params=params, files=files, token=token)
        code = payload.get("code", 0)
        if code == 0:
            return payload.get("data", payload)
        if refresh and code in (99991661, 99991663, 99991668, 99991677):
            token = self.user_token(force=True)
            if token:
                payload = self._raw(method, path, body=body, params=params, files=files, token=token)
                code = payload.get("code", 0)
                if code == 0:
                    return payload.get("data", payload)
        raise FeishuError(code, payload.get("msg", "接口错误"), path=path, payload=payload)

    # ---------------------------------------------------------------- HTTP
    def _raw(self, method: str, path: str, *, body=None, params=None, auth=True, files=None, token: str | None = None):
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        headers = {"Content-Type": "application/json; charset=utf-8"}
        data: bytes | None = None

        if files is not None:
            boundary = "----dsh" + uuid.uuid4().hex
            chunks: list[bytes] = []
            for field, value in (files.pop("_fields", {}) or {}).items():
                chunks.append(
                    f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"\r\n\r\n{value}\r\n'.encode()
                )
            for field, path_obj in files.items():
                p = Path(path_obj)
                ctype = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
                chunks.append(
                    (
                        f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; '
                        f'filename="{p.name}"\r\nContent-Type: {ctype}\r\n\r\n'
                    ).encode()
                )
                chunks.append(p.read_bytes())
                chunks.append(b"\r\n")
            chunks.append(f"--{boundary}--\r\n".encode())
            data = b"".join(chunks)
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        elif body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")

        if token:
            headers["Authorization"] = "Bearer " + token
        elif auth:
            headers["Authorization"] = "Bearer " + self.tenant_token()

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:  # 飞书 4xx 也带 JSON body
            text = exc.read().decode("utf-8", "replace")
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                raise FeishuError(exc.code, text[:300], path=path) from exc
        except urllib.error.URLError as exc:
            raise FeishuError("NETWORK", str(exc.reason), path=path) from exc
        return payload

    def _call(self, method: str, path: str, *, body=None, params=None, files=None, refresh=True):
        payload = self._raw(method, path, body=body, params=params, files=files)
        code = payload.get("code", 0)
        if code == 0:
            return payload.get("data", payload)
        # token 失效：刷新后重试一次
        if refresh and code in (99991661, 99991663, 99991668):
            self._token = None
            self.tenant_token(force=True)
            return self._call(method, path, body=body, params=params, files=files, refresh=False)
        raise FeishuError(code, payload.get("msg", "接口错误"), path=path, payload=payload)

    # ---------------------------------------------------------------- 消息
    def send_text(self, receive_id: str, text: str, *, id_type: str = "open_id") -> dict:
        return self._call(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": id_type},
            body={"receive_id": receive_id, "msg_type": "text", "content": json.dumps({"text": text}, ensure_ascii=False)},
        )

    def send_card(self, receive_id: str, card: dict, *, id_type: str = "open_id") -> dict:
        return self._call(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": id_type},
            body={"receive_id": receive_id, "msg_type": "interactive", "content": json.dumps(card, ensure_ascii=False)},
        )

    def send_markdown_card(
        self,
        receive_id: str,
        title: str,
        markdown: str,
        *,
        id_type: str = "open_id",
        template: str = "blue",
        note: str = "",
    ) -> dict:
        """用卡片渲染 Markdown（lark_md 支持 **粗体**、[链接](url)、<at id=..>、列表等）。"""
        elements: list[dict] = [{"tag": "markdown", "content": markdown}]
        if note:
            elements.append({"tag": "hr"})
            elements.append({"tag": "note", "elements": [{"tag": "plain_text", "content": note}]})
        card = {
            "config": {"wide_screen_mode": True, "update_multi": True},
            "header": {
                "template": template,
                "title": {"tag": "plain_text", "content": title},
            },
            "elements": elements,
        }
        return self.send_card(receive_id, card, id_type=id_type)

    def upload_file(self, path: str, *, file_type: str = "stream") -> str:
        info = self._call(
            "POST",
            "/open-apis/im/v1/files",
            files={"_fields": {"file_name": Path(path).name, "file_type": file_type}, "file": path},
        )
        return info["file_key"]

    def upload_image(self, path: str) -> str:
        info = self._call("POST", "/open-apis/im/v1/images", files={"_fields": {"image_type": "message"}, "image": path})
        return info["image_key"]

    def send_file(self, receive_id: str, path: str, *, id_type: str = "open_id") -> dict:
        key = self.upload_file(path)
        return self._call(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": id_type},
            body={"receive_id": receive_id, "msg_type": "file", "content": json.dumps({"file_key": key})},
        )

    def send_image(self, receive_id: str, path: str, *, id_type: str = "open_id") -> dict:
        key = self.upload_image(path)
        return self._call(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": id_type},
            body={"receive_id": receive_id, "msg_type": "image", "content": json.dumps({"image_key": key})},
        )

    def reply_text(self, message_id: str, text: str) -> dict:
        return self._call(
            "POST",
            f"/open-apis/im/v1/messages/{message_id}/reply",
            body={"msg_type": "text", "content": json.dumps({"text": text}, ensure_ascii=False)},
        )

    def download_resource(self, message_id: str, file_key: str, *, kind: str = "image") -> bytes:
        """下载消息里的图片/文件资源（返回二进制）。kind: image | file。"""
        url = (
            f"{self.base_url}/open-apis/im/v1/messages/{message_id}/resources/"
            f"{urllib.parse.quote(file_key)}?type={kind}"
        )
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + self.tenant_token()})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                blob = resp.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:200]
            raise FeishuError(exc.code, detail, path="download_resource") from exc
        except urllib.error.URLError as exc:
            raise FeishuError("NETWORK", str(exc.reason), path="download_resource") from exc
        if not blob:
            raise FeishuError("EMPTY", "资源为空", path="download_resource")
        return blob

    def add_reaction(self, message_id: str, emoji_type: str = "THUMBSUP") -> dict:
        """给某条消息加表情回复（相当于"已读/收到"的轻提示）。"""
        return self._call(
            "POST",
            f"/open-apis/im/v1/messages/{message_id}/reactions",
            body={"reaction_type": {"emoji_type": emoji_type}},
        )

    def reply_card(self, message_id: str, card: dict) -> dict:
        return self._call(
            "POST",
            f"/open-apis/im/v1/messages/{message_id}/reply",
            body={"msg_type": "interactive", "content": json.dumps(card, ensure_ascii=False)},
        )

    def reply_markdown(self, message_id: str, title: str, markdown: str, *, template: str = "blue") -> dict:
        card = {
            "config": {"wide_screen_mode": True},
            "header": {"template": template, "title": {"tag": "plain_text", "content": title}},
            "elements": [{"tag": "markdown", "content": markdown}],
        }
        return self.reply_card(message_id, card)

    # ---------------------------------------------------------------- 会话
    def bot_info(self) -> dict:
        info = self._raw("GET", "/open-apis/bot/v3/info")
        return info.get("bot", info)

    def list_chats(self, page_size: int = 50) -> list[dict]:
        data = self._call("GET", "/open-apis/im/v1/chats", params={"page_size": page_size})
        return data.get("items", [])

    def chat_members(self, chat_id: str, page_size: int = 50) -> list[dict]:
        data = self._call(
            "GET",
            f"/open-apis/im/v1/chats/{chat_id}/members",
            params={"member_id_type": "open_id", "page_size": page_size},
        )
        return data.get("items", [])

    def resolve_user_ids(self, *, emails=None, mobiles=None) -> dict:
        body = {}
        if emails:
            body["emails"] = list(emails)
        if mobiles:
            body["mobiles"] = list(mobiles)
        data = self._call("POST", "/open-apis/contact/v3/users/batch_get_id", params={"user_id_type": "open_id"}, body=body)
        return data
