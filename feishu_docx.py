"""飞书文档（docx / wiki）读写小工具 —— MomoBit 专用，省掉每次重推 API。

底层复用同目录 ``feishu_client.FeishuClient``（自带 tenant_access_token 缓存）。

命令行（最常用，agent 直接调，不用再写临时脚本）::

    python feishu_docx.py id      <url|token>          # 链接/裸 token -> docx document_id
    python feishu_docx.py read    <url|token> [--tail 200] [--head 200]
    python feishu_docx.py blocks  <url|token> [--grep 关键词] [--type 2] [--limit 20]
    python feishu_docx.py append  <url|token> "文本" [--style text|h1|h2|h3|bullet|ordered|quote|code] [--index N] [--file 文件]
    python feishu_docx.py write   <url|token> --file 草稿.md [--index N]   # 一次成稿：md -> 多个块，单次请求
    python feishu_docx.py edit    <url|token> <block_id> "新文本"
    python feishu_docx.py rmblock <url|token> <parent_block_id> <start_index> [end_index]
    python feishu_docx.py perm    <url|token>
    python feishu_docx.py create  "标题" [--folder 文件夹token]
    python feishu_docx.py delete  <url|token>

Python 里也能直接 import 用：

    from feishu_docx import resolve_doc, get_text, append_text
    doc = resolve_doc("https://xx.feishu.cn/wiki/xxxx")
    append_text(doc, "……")
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from feishu_client import FeishuClient, FeishuError  # noqa: E402

API = "/open-apis/docx/v1/documents"

# 常用块：名字 -> (block_type, JSON 字段名)
STYLES = {
    "text": (2, "text"),
    "h1": (3, "heading1"),
    "h2": (4, "heading2"),
    "h3": (5, "heading3"),
    "h4": (6, "heading4"),
    "h5": (7, "heading5"),
    "h6": (8, "heading6"),
    "bullet": (12, "bullet"),
    "ordered": (13, "ordered"),
    "code": (14, "code"),
    "quote": (15, "quote"),
}
TYPE_NAMES = {v[0]: k for k, v in STYLES.items()}
TYPE_NAMES[1] = "page"


def _client() -> FeishuClient:
    return FeishuClient.from_env()


def make_block(kind: str, text: str) -> dict:
    """构造一个文本类块。kind 见 STYLES。"""
    block_type, field = STYLES[kind]
    return {field: {"elements": [{"text_run": {"content": text}}], "style": {}}, "block_type": block_type}


def resolve_doc(target: str, cli: FeishuClient | None = None) -> str:
    """把 wiki 链接、docx 链接或裸 token 统一解析成 docx document_id。"""
    cli = cli or _client()
    if not target or not target.strip():
        raise FeishuError("ARGS", "缺少文档链接或 token")
    tok = target.strip().split("?")[0].rstrip("/").split("/")[-1]
    if "/docx/" in target:
        return tok
    if "/wiki/" in target or tok.startswith(("wik", "IIX")):
        node = cli._call(
            "GET", "/open-apis/wiki/v2/spaces/get_node", params={"token": tok, "obj_type": "wiki"}
        ).get("node", {})
        if node.get("obj_type") != "docx":
            raise FeishuError("OBJ_TYPE", f"wiki 节点类型是 {node.get('obj_type')}，不是 docx")
        return node["obj_token"]
    # 裸 token：先当 wiki 试，失败就当 docx id
    try:
        node = cli._call(
            "GET", "/open-apis/wiki/v2/spaces/get_node", params={"token": tok, "obj_type": "wiki"}
        ).get("node", {})
        if node.get("obj_type") == "docx":
            return node["obj_token"]
    except FeishuError:
        pass
    return tok


def get_text(doc: str, cli: FeishuClient | None = None) -> str:
    cli = cli or _client()
    return cli._call("GET", f"{API}/{doc}/raw_content").get("content", "")


def get_blocks(doc: str, cli: FeishuClient | None = None) -> list[dict]:
    """取全部块（自动翻页）。"""
    cli = cli or _client()
    items: list[dict] = []
    token = ""
    while True:
        params = {"page_size": 500, "document_revision_id": -1}
        if token:
            params["page_token"] = token
        data = cli._call("GET", f"{API}/{doc}/blocks", params=params)
        items.extend(data.get("items", []))
        token = data.get("page_token", "")
        if not data.get("has_more") or not token:
            return items


def block_text(block: dict) -> str:
    """从一个块里取出纯文本（标题/正文/列表/引用都适用）。"""
    for key, value in block.items():
        if isinstance(value, dict) and "elements" in value:
            return "".join(
                el.get("text_run", {}).get("content", "")
                for el in value["elements"]
                if isinstance(el, dict)
            )
    return ""


def find_blocks(doc: str, needle: str = "", block_type: int | None = None) -> list[dict]:
    hits = []
    for b in get_blocks(doc):
        if block_type is not None and b.get("block_type") != block_type:
            continue
        if needle and needle not in block_text(b):
            continue
        hits.append(b)
    return hits


def append_block(
    doc: str, text: str, kind: str = "text", index: int | None = None, cli: FeishuClient | None = None
) -> dict:
    """在文档根节点追加一个块；index=None 表示追加到最末尾。"""
    cli = cli or _client()
    if index is None:
        # 根节点的 children 数量 = 追加到最末尾
        root = cli._call("GET", f"{API}/{doc}/blocks/{doc}", params={}).get("block", {})
        index = len(root.get("children", []) or [])
    return cli._call(
        "POST",
        f"{API}/{doc}/blocks/{doc}/children",
        body={"children": [make_block(kind, text)], "index": index},
        params={"document_revision_id": -1},
    )


def _join_paragraph(lines: list[str]) -> str:
    """把一段内的多行拼起来：中文直接接，英文之间补空格。"""
    out = ""
    for line in lines:
        line = line.strip()
        if not line:
            continue
        if out and (out[-1].isascii() and out[-1].isalnum()) and (line[0].isascii() and line[0].isalnum()):
            out += " "
        out += line
    return out


def parse_markdown(text: str) -> list[tuple[str, str]]:
    """轻量 markdown -> [(style, text)]。

    支持 #~#### 标题、- / * 无序、1. / 1) 有序、> 引用、``` 代码块、空行分段；
    其它连续行合成一个正文段。刻意不做行内加粗/链接，飞书 text_run 不吃。
    """
    blocks: list[tuple[str, str]] = []
    buf: list[str] = []
    fence: list[str] | None = None

    def flush() -> None:
        if buf:
            para = _join_paragraph(buf)
            if para:
                blocks.append(("text", para))
            buf.clear()

    for raw in text.splitlines():
        line = raw.rstrip()
        if line.strip().startswith("```"):
            if fence is None:
                flush()
                fence = []
            else:
                blocks.append(("code", "\n".join(fence)))
                fence = None
            continue
        if fence is not None:
            fence.append(line)
            continue
        if not line.strip():
            flush()
            continue
        hit = None
        if line.startswith("#"):
            level = len(line) - len(line.lstrip("#"))
            if line[level : level + 1] == " " and 1 <= level <= 6:
                hit = (f"h{level}" if level <= 6 else "text", line[level:].strip())
        if hit is None and line.lstrip().startswith(("- ", "* ")):
            hit = ("bullet", line.lstrip()[2:].strip())
        if hit is None:
            import re

            m = re.match(r"^\s*\d+[.)]\s+(.*)$", line)
            if m:
                hit = ("ordered", m.group(1).strip())
        if hit is None and line.lstrip().startswith("> "):
            hit = ("quote", line.lstrip()[2:].strip())
        if hit is not None:
            flush()
            blocks.append(hit)
        else:
            buf.append(line)
    if fence is not None:
        blocks.append(("code", "\n".join(fence)))
    flush()
    return blocks


def append_blocks(
    doc: str, blocks: list[tuple[str, str]], index: int | None = None, cli: FeishuClient | None = None
) -> list[str]:
    """一次请求追加多个块（按 CHUNK 分批），返回新块 id 列表。index=None 追加到末尾。"""
    cli = cli or _client()
    if not blocks:
        return []
    if index is None:
        root = cli._call("GET", f"{API}/{doc}/blocks/{doc}", params={}).get("block", {})
        index = len(root.get("children", []) or [])
    ids: list[str] = []
    chunk = 40
    for i in range(0, len(blocks), chunk):
        part = blocks[i : i + chunk]
        data = cli._call(
            "POST",
            f"{API}/{doc}/blocks/{doc}/children",
            body={"children": [make_block(k, t) for k, t in part], "index": index},
            params={"document_revision_id": -1},
        )
        ids.extend(c.get("block_id", "") for c in data.get("children", []))
        index += len(part)
    return ids


def write_markdown(
    doc: str, text: str, index: int | None = None, cli: FeishuClient | None = None
) -> list[str]:
    """把 markdown 文本解析成块并一次性写进文档，返回新块 id。"""
    return append_blocks(doc, parse_markdown(text), index, cli)


def update_block(doc: str, block_id: str, text: str, cli: FeishuClient | None = None) -> dict:
    """整体替换某个块的文本（保留块类型）。"""
    cli = cli or _client()
    block = cli._call("GET", f"{API}/{doc}/blocks/{block_id}", params={}).get("block", {})
    field = None
    for key, value in block.items():
        if isinstance(value, dict) and "elements" in value:
            field = key
            break
    if field is None:
        raise FeishuError("NO_TEXT", f"块 {block_id} 不是文本类块，不能按文本改")
    # 实测：正文/标题/列表都吃同一个 update_text_elements，不需要按类型拼字段名
    return cli._call(
        "PATCH",
        f"{API}/{doc}/blocks/{block_id}",
        body={"update_text_elements": {"elements": [{"text_run": {"content": text}}]}},
        params={"document_revision_id": -1},
    )


def delete_blocks(doc: str, parent: str, start: int, end: int | None = None, cli: FeishuClient | None = None) -> dict:
    """删除 parent 下 [start, end) 区间的子块（index 从 0 开始）。"""
    cli = cli or _client()
    end = start + 1 if end is None else end
    return cli._call(
        "DELETE",
        f"{API}/{doc}/blocks/{parent}/children/batch_delete",
        body={"start_index": start, "end_index": end},
        params={"document_revision_id": -1},
    )


def create_doc(title: str, folder: str = "", cli: FeishuClient | None = None) -> str:
    cli = cli or _client()
    data = cli._call("POST", API, body={"title": title, "folder_token": folder})
    return data["document"]["document_id"]


def delete_doc(doc: str, cli: FeishuClient | None = None) -> dict:
    cli = cli or _client()
    return cli._call("DELETE", f"/open-apis/drive/v1/files/{doc}", params={"type": "docx"})


def permissions(doc: str, cli: FeishuClient | None = None) -> list[dict]:
    cli = cli or _client()
    return cli._call("GET", f"/open-apis/drive/v1/permissions/{doc}/members", params={"type": "docx"}).get("items", [])


# ------------------------------------------------------------------ CLI
def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="飞书 docx/wiki 读写")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("id")
    sp.add_argument("target")

    sp = sub.add_parser("read")
    sp.add_argument("target")
    sp.add_argument("--head", type=int, default=0)
    sp.add_argument("--tail", type=int, default=0)

    sp = sub.add_parser("blocks")
    sp.add_argument("target")
    sp.add_argument("--grep", default="")
    sp.add_argument("--type", type=int)
    sp.add_argument("--limit", type=int, default=30)

    sp = sub.add_parser("append")
    sp.add_argument("target")
    sp.add_argument("text", nargs="?")
    sp.add_argument("--file")
    sp.add_argument("--style", default="text", choices=list(STYLES))
    sp.add_argument("--index", type=int)

    sp = sub.add_parser("write")
    sp.add_argument("target")
    sp.add_argument("--file", required=True)
    sp.add_argument("--index", type=int)

    sp = sub.add_parser("edit")
    sp.add_argument("target")
    sp.add_argument("block_id")
    sp.add_argument("text", nargs="?")
    sp.add_argument("--file")

    sp = sub.add_parser("rmblock")
    sp.add_argument("target")
    sp.add_argument("parent")
    sp.add_argument("start", type=int)
    sp.add_argument("end", type=int, nargs="?")

    sp = sub.add_parser("perm")
    sp.add_argument("target")

    sp = sub.add_parser("create")
    sp.add_argument("title")
    sp.add_argument("--folder", default="")

    sp = sub.add_parser("delete")
    sp.add_argument("target")

    a = p.parse_args(argv)
    try:
        if a.cmd == "id":
            print(resolve_doc(a.target))
        elif a.cmd == "read":
            text = get_text(resolve_doc(a.target))
            if a.head:
                text = text[: a.head]
            elif a.tail:
                text = text[-a.tail :]
            print(text)
        elif a.cmd == "blocks":
            hits = find_blocks(resolve_doc(a.target), a.grep, a.type)[: a.limit]
            for b in hits:
                print(b["block_id"], TYPE_NAMES.get(b.get("block_type"), b.get("block_type")), block_text(b)[:80])
            print(f"-- {len(hits)} 个块")
        elif a.cmd == "append":
            text = Path(a.file).read_text(encoding="utf-8") if a.file else (a.text or "")
            doc = resolve_doc(a.target)
            r = append_block(doc, text, a.style, a.index)
            print("ok", r["children"][0]["block_id"])
        elif a.cmd == "write":
            md = Path(a.file).read_text(encoding="utf-8-sig")
            blocks = parse_markdown(md)
            ids = append_blocks(resolve_doc(a.target), blocks, a.index)
            print(f"ok {len(blocks)} blocks", ids[0] if ids else "", ids[-1] if ids else "")
        elif a.cmd == "edit":
            text = Path(a.file).read_text(encoding="utf-8") if a.file else (a.text or "")
            doc = resolve_doc(a.target)
            update_block(doc, a.block_id, text)
            print("ok", a.block_id)
        elif a.cmd == "rmblock":
            doc = resolve_doc(a.target)
            delete_blocks(doc, a.parent, a.start, a.end)
            print("ok deleted", a.start, a.end if a.end is not None else a.start + 1)
        elif a.cmd == "perm":
            for m in permissions(resolve_doc(a.target)):
                print(m.get("member_id"), m.get("member_type"), m.get("perm"))
        elif a.cmd == "create":
            print(create_doc(a.title, a.folder))
        elif a.cmd == "delete":
            delete_doc(resolve_doc(a.target))
            print("ok deleted")
        return 0
    except FeishuError as exc:
        print(f"ERR {exc.code} {exc.msg}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001 - CLI 兜底，避免整屏 traceback
        print(f"ERR {type(exc).__name__} {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
