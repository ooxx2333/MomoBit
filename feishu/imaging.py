"""图片能力：文生图 + 联网搜图（都无需 API Key）。

* 生成：Pollinations（免费、无需 Key）。装了 arkcli 且 Agent Plan 有效时可走
  `arkcli +gen`，失败自动回落到 Pollinations。
* 搜图：Bing 图片搜索页面解析（免 Key），下载原图后由调用方上传到飞书。
"""

from __future__ import annotations

import json
import random
import re
import shutil
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)


class ImageError(Exception):
    pass


def _opener(proxy: str = ""):
    if not proxy:
        return urllib.request.build_opener()
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy})
    )


def _get(url: str, *, timeout: int = 60, referer: str = "", proxy: str = "") -> bytes:
    headers = {"User-Agent": UA}
    if referer:
        headers["Referer"] = referer
    req = urllib.request.Request(url, headers=headers)
    with _opener(proxy).open(req, timeout=timeout) as resp:
        return resp.read()


def detect_local_proxy(candidates: tuple[tuple[str, int], ...] = (("127.0.0.1", 7893), ("127.0.0.1", 7890),
                                                                ("127.0.0.1", 7891), ("127.0.0.1", 10809),
                                                                ("127.0.0.1", 1080))) -> str:
    """本机常见的 Clash/V2Ray 混合端口，返回第一个能连上的 http 代理地址。"""
    import socket

    for host, port in candidates:
        sock = socket.socket()
        sock.settimeout(0.4)
        try:
            if sock.connect_ex((host, port)) == 0:
                return f"http://{host}:{port}"
        finally:
            sock.close()
    return ""


# ---------------------------------------------------------------- 文生图
def generate_pollinations(prompt: str, out_dir: Path, *, size: int = 1024, proxy: str = "") -> Path:
    """Pollinations 免费出图。

    实测：国内直连现在会返回 **402 Payment Required**（按地区限流），走代理才 200，
    所以这里先试代理、再试直连，两边都失败才算真失败。
    """
    seed = random.randint(1, 10**9)
    query = urllib.parse.urlencode(
        {"width": size, "height": size, "nologo": "true", "seed": seed}
    )
    url = f"https://image.pollinations.ai/prompt/{urllib.parse.quote(prompt)}?{query}"
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"gen-{int(time.time())}-{seed % 10000}.jpg"

    last_err: Exception | None = None
    routes = ([proxy] if proxy else []) + [""]
    # 402 是「短时间请求太密」的限流，隔几秒就好；退避重试比换参数有效
    backoff = (0, 5, 10)
    for round_index, wait in enumerate(backoff):
        if wait:
            time.sleep(wait)
        for attempt_proxy in routes:
            try:
                blob = _get(url, timeout=180, proxy=attempt_proxy)
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                print(f"[imaging] pollinations 失败（proxy={attempt_proxy or '直连'}，第{round_index + 1}轮）：{exc}")
                continue
            if len(blob) < 5000:
                last_err = ImageError(f"生成结果异常（{len(blob)} bytes）")
                continue
            path.write_bytes(blob)
            return path
    raise ImageError(f"pollinations 失败：{last_err}")


def generate_arkcli(prompt: str, out_dir: Path, *, model: str = "doubao-seedream-5.0-pro") -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    exe = shutil.which("arkcli") or shutil.which("arkcli.cmd")
    if not exe:
        raise ImageError("本机没装 arkcli")
    cmd = [
        exe,
        "+gen",
        "--model",
        model,
        "--modality",
        "image",
        "--no-open",
        "--save-to",
        str(out_dir),
        "--format",
        "json",
        prompt,
    ]
    # .cmd 需要经过 cmd.exe 才能执行
    run_cmd: list[str] = ["cmd", "/c", *cmd] if exe.lower().endswith((".cmd", ".bat")) else cmd
    proc = subprocess.run(run_cmd, capture_output=True, timeout=300)
    out = proc.stdout.decode("utf-8", "replace").strip()
    err = proc.stderr.decode("utf-8", "replace").strip()
    blob = out if "{" in out else err
    data = None
    if "{" in blob:
        try:
            data = json.loads(blob[blob.index("{") : blob.rindex("}") + 1])
        except (ValueError, json.JSONDecodeError):
            data = None
    if not isinstance(data, dict):
        raise ImageError((err or out or "arkcli 无输出")[:200])
    if data.get("ok") is False or data.get("error"):
        message = (data.get("error") or {}).get("message", data.get("error"))
        raise ImageError(str(message)[:200])
    local = data.get("local_path") or (data.get("data") or {}).get("local_path")
    if not local or not Path(local).is_file():
        raise ImageError("arkcli 没返回本地文件")
    return Path(local)


def _save_bytes(blob: bytes, out_dir: Path, tag: str) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    ext = ".png" if blob[:4] == b"\x89PNG" else ".jpg"
    path = out_dir / f"{tag}-{int(time.time())}-{random.randint(1000, 9999)}{ext}"
    path.write_bytes(blob)
    return path


def _post_json(url: str, payload: dict, headers: dict, *, timeout: int = 300, proxy: str = "") -> dict:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": "application/json", **headers},
    )
    try:
        with _opener(proxy).open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        raise ImageError(f"HTTP {exc.code}：{detail}") from exc


def generate_openai(
    prompt: str,
    out_dir: Path,
    *,
    api_key: str,
    base_url: str = "https://api.openai.com/v1",
    model: str = "gpt-image-1",
    size: str = "1024x1024",
    proxy: str = "",
) -> Path:
    """OpenAI 官方 / 任意 OpenAI 兼容中转（国内镜像）都用这个。

    返回 b64_json（gpt-image-1）或 url（dall-e-3 / 部分中转）都能处理。
    proxy 形如 http://127.0.0.1:7890 —— 只影响这一次出图请求，不动全局。
    """
    if not api_key:
        raise ImageError("没有配置 OPENAI_API_KEY")
    data = _post_json(
        f"{base_url.rstrip('/')}/images/generations",
        {"model": model, "prompt": prompt, "size": size, "n": 1},
        {"Authorization": f"Bearer {api_key}"},
        proxy=proxy,
    )
    items = data.get("data") or []
    if not items:
        raise ImageError(f"接口没返回图片：{str(data)[:200]}")
    item = items[0]
    if item.get("b64_json"):
        import base64

        return _save_bytes(base64.b64decode(item["b64_json"]), out_dir, "openai")
    if item.get("url"):
        return _save_bytes(_get(item["url"], timeout=120), out_dir, "openai")
    raise ImageError("接口返回里既没有 b64_json 也没有 url")


def generate_siliconflow(
    prompt: str,
    out_dir: Path,
    *,
    api_key: str,
    base_url: str = "https://api.siliconflow.cn/v1",
    model: str = "black-forest-labs/FLUX.1-schnell",
    size: str = "1024x1024",
) -> Path:
    """硅基流动（国内直连，响应是 images[].url，跟 OpenAI 的形状不同）。"""
    if not api_key:
        raise ImageError("没有配置 SILICONFLOW_API_KEY")
    data = _post_json(
        f"{base_url.rstrip('/')}/images/generations",
        {"model": model, "prompt": prompt, "image_size": size, "batch_size": 1},
        {"Authorization": f"Bearer {api_key}"},
    )
    images = data.get("images") or []
    if not images or not images[0].get("url"):
        raise ImageError(f"接口没返回图片：{str(data)[:200]}")
    return _save_bytes(_get(images[0]["url"], timeout=120), out_dir, "siliconflow")


def generate_image(
    prompt: str,
    out_dir: Path,
    *,
    prefer: str = "auto",
    openai_key: str = "",
    openai_base: str = "https://api.openai.com/v1",
    openai_model: str = "gpt-image-1",
    sf_key: str = "",
    sf_base: str = "https://api.siliconflow.cn/v1",
    sf_model: str = "black-forest-labs/FLUX.1-schnell",
    size: str = "1024x1024",
    proxy: str = "",
) -> tuple[Path, str]:
    """按优先级尝试可用引擎，返回 (图片路径, 引擎名)。

    默认(auto)只用**免费**的：Pollinations（无 key）→ 硅基流动（注册赠额度）。
    收费引擎（arkcli 订阅 / OpenAI）**不会自动使用**，必须显式 IMAGE_ENGINE=arkcli 或 openai。
    proxy 只作用于 openai 这一路。
    """
    prefer = (prefer or "auto").lower()
    engines: list[tuple[str, callable]] = []

    if prefer in ("openai", "gpt"):
        engines.append(
            ("openai", lambda: generate_openai(
                prompt, out_dir, api_key=openai_key, base_url=openai_base,
                model=openai_model, size=size, proxy=proxy))
        )
    elif prefer in ("arkcli",):
        engines.append(("arkcli", lambda: generate_arkcli(prompt, out_dir)))
    elif prefer in ("siliconflow", "sf"):
        engines.append(
            ("siliconflow", lambda: generate_siliconflow(
                prompt, out_dir, api_key=sf_key, base_url=sf_base,
                model=sf_model, size=size))
        )
    elif prefer == "pollinations":
        engines.append(("pollinations", lambda: generate_pollinations(prompt, out_dir, proxy=proxy)))
    else:  # auto：只走免费
        engines.append(("pollinations", lambda: generate_pollinations(prompt, out_dir, proxy=proxy)))
        if sf_key:
            engines.append(
                ("siliconflow", lambda: generate_siliconflow(
                    prompt, out_dir, api_key=sf_key, base_url=sf_base,
                    model=sf_model, size=size))
            )

    errors = []
    for index, (name, fn) in enumerate(engines):
        try:
            return fn(), name
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{name}: {exc}")
            has_next = index < len(engines) - 1
            print(f"[imaging] {name} 失败{'，试下一个' if has_next else ''}：{exc}")
            if not has_next or prefer not in ("auto",):
                raise ImageError(f"{name} 失败：{exc}")
    raise ImageError("所有出图引擎都失败：" + " | ".join(errors))


# ---------------------------------------------------------------- 搜图
def search_images(query: str, limit: int = 4) -> list[tuple[str, str]]:
    """Bing 图片搜索，返回 [(原图直链, 缩略图直链)]，去重、过滤 gif。"""
    pairs: list[tuple[str, str]] = []
    seen: set[str] = set()
    for first in (1, 11, 21):
        if len(pairs) >= limit:
            break
        url = "https://cn.bing.com/images/search?" + urllib.parse.urlencode(
            {"q": query, "form": "HDRSC2", "first": str(first)}
        )
        try:
            html = _get(url, timeout=40).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            break

        def grab(pattern: str) -> list[str]:
            out = []
            for raw in re.findall(pattern, html):
                if isinstance(raw, tuple):
                    raw = raw[0]
                link = raw.replace("&amp;", "&").replace("\\/", "/")
                if not link.lower().startswith("http") or link.lower().endswith(".gif"):
                    continue
                if link not in out:
                    out.append(link)
            return out

        originals = grab(r'murl&quot;:&quot;(.+?)&quot;')
        thumbs = grab(r'turl&quot;:&quot;(.+?)&quot;')
        for i, orig in enumerate(originals):
            if orig in seen:
                continue
            seen.add(orig)
            pairs.append((orig, thumbs[i] if i < len(thumbs) else ""))
            if len(pairs) >= limit:
                break
    if not pairs:
        raise ImageError("没搜到图片")
    return pairs


def fetch_first(pairs: list[tuple[str, str]], out_dir: Path, *, limit: int = 1) -> list[Path]:
    """先试原图，再试 Bing 缩略图（tse*.mm.bing.net 通常可达），最多 limit 张。"""
    got: list[Path] = []
    for orig, thumb in pairs:
        if len(got) >= limit:
            break
        for candidate in (orig, thumb):
            if not candidate:
                continue
            try:
                got.append(download_image(candidate, out_dir, len(got)))
                break
            except Exception as exc:  # noqa: BLE001
                print(f"[imaging] 跳过不可用图片 {candidate[:70]}：{exc}")
    if not got:
        raise ImageError("候选图片都下载失败")
    return got


def download_image(url: str, out_dir: Path, index: int = 0) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    blob = _get(url, timeout=60, referer="https://cn.bing.com/")
    if len(blob) < 3000:
        raise ImageError(f"图片太小（{len(blob)} bytes）")
    ext = ".png" if blob[:4] == b"\x89PNG" else ".jpg"
    path = out_dir / f"search-{int(time.time())}-{index}{ext}"
    path.write_bytes(blob)
    return path
