# -*- coding: utf-8 -*-
"""Hacker News CLI —— hackernews 插件的命令行入口（全局命令 ``hn``）。

设计背景：
    插件不再提供 ``tools/`` 下的 Agent 工具（避免污染每个 Agent 的工具列表），
    改为「CLI + rule」：Agent 通过 ``execute_script`` 调用 ``hn`` 命令，
    rule 指导何时用、怎么用。前端侧边栏则经 ``plugin/api.py`` 的
    ``function-call`` 调用同一套实现。

用法::

    hn list [--type top|new|best|ask|show|job|poll] [--limit N] [--offset N]
            [--sort default|score|comments|time|time_asc] [--json]
    hn item <id> [--no-comments] [--max-comments N] [--depth N] [--json]
    hn search <query> [--limit N] [--sort relevance|date|score|comments] [--json]
    hn fetch <url> [--mode text|complete] [--max-chars N] [--json]

``fetch`` 抓取网页正文并转为 Markdown：优先用内置 ``read_webpage`` 的
Playwright 无头浏览器管线（支持 JS 动态渲染），不可用时降级 requests。
CLI 运行在用户终端，Playwright 缺失时的安装确认走本地输入，不会卡死。

数据来源：``plugin/api.py``（官方 Firebase API + Algolia 搜索）。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from typing import Any, Dict, List, Optional

# 确保能 import 同目录的 api.py（plugin/ 不在 sys.path）
_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

_API_MODULE_NAME = "hackernews_plugin_api"


def _load_api():
    """按文件路径加载 plugin/api.py。

    每次调用都重新加载，不复用 sys.modules 中的旧模块：插件升级/修改 api.py 后
    进程内仍是旧代码会导致属性缺失。重新加载保证与磁盘一致。
    """
    api_path = os.path.join(_THIS_DIR, "api.py")
    spec = importlib.util.spec_from_file_location(_API_MODULE_NAME, api_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"无法加载插件 API: {api_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[_API_MODULE_NAME] = module
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------
# 输出格式化
# ---------------------------------------------------------------------------
def _fmt_story_line(idx: int, it: Dict[str, Any]) -> str:
    title = it.get("title") or "(无标题)"
    score = it.get("score")
    score_s = f"{score}分" if score is not None else "-"
    return (
        f"{idx}. [{title}]({it.get('url')})\n"
        f"   id={it.get('id')} · {score_s} · {it.get('comments', 0)} 评论 · "
        f"by {it.get('by') or '-'} · {it.get('time') or ''}"
    )


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _fail(msg: str, code: int = 1) -> int:
    print(f"✗ {msg}", file=sys.stderr)
    return code


# ---------------------------------------------------------------------------
# 子命令实现
# ---------------------------------------------------------------------------
def _cmd_list(api: Any, args: argparse.Namespace) -> int:
    res = api.list_stories(
        story_type=args.type,
        limit=args.limit,
        offset=args.offset,
        sort=args.sort,
    )
    if not res.get("success"):
        return _fail(res.get("error", "获取列表失败"))
    if args.json:
        _print_json(res["data"])
        return 0
    data = res["data"]
    items = data.get("items") or []
    print(
        f"# Hacker News · {data.get('label')}"
        f"（共 {data.get('total')} 条，offset={data.get('offset')}）\n"
    )
    if not items:
        print("（无数据）")
        return 0
    for i, it in enumerate(items, 1):
        print(_fmt_story_line(i, it))
    return 0


def _cmd_item(api: Any, args: argparse.Namespace) -> int:
    res = api.get_item(
        args.id,
        with_comments=not args.no_comments,
        max_comments=args.max_comments,
        depth=args.depth,
    )
    if not res.get("success"):
        return _fail(res.get("error", "获取详情失败"))
    if args.json:
        _print_json(res["data"])
        return 0
    d = res["data"]
    print(f"# {d.get('title')}")
    print(
        f"- id: {d.get('id')} · 类型: {d.get('type')} · "
        f"{d.get('score')} 分 · {d.get('comments')} 评论"
    )
    print(f"- 作者: {d.get('by')} · {d.get('time')}")
    print(f"- 原文: {d.get('url')}")
    print(f"- HN 讨论: {d.get('hn_url')}")
    if d.get("text"):
        print("\n## 正文/描述\n" + str(d["text"]))
    comments = d.get("comment_list")
    if comments is not None:
        print(f"\n## 评论（{len(comments)} 条）")
        for c in comments:
            indent = "  " * int(c.get("depth", 0))
            text = (c.get("text") or "").replace("\n", " ")
            if len(text) > 300:
                text = text[:300] + "…"
            print(f"{indent}- **{c.get('by') or '-'}**（{c.get('time')}）: {text}")
        if d.get("comment_error"):
            print(f"（部分评论获取失败: {d['comment_error']}）")
    return 0


def _cmd_search(api: Any, args: argparse.Namespace) -> int:
    res = api.search_stories(args.query, limit=args.limit, sort=args.sort)
    if not res.get("success"):
        return _fail(res.get("error", "搜索失败"))
    if args.json:
        _print_json(res["data"])
        return 0
    data = res["data"]
    items = data.get("items") or []
    print(
        f"# HN 搜索「{data.get('query')}」"
        f"（命中 {data.get('nb_hits')} 条，返回 {len(items)} 条）\n"
    )
    if not items:
        print("（无结果）")
        return 0
    for i, it in enumerate(items, 1):
        print(_fmt_story_line(i, it))
    return 0


def _cmd_fetch(api: Any, args: argparse.Namespace) -> int:
    """抓取网页正文并转为 Markdown（Playwright 优先，requests 降级）。"""
    url = (args.url or "").strip()
    if not url:
        return _fail("缺少 url")
    mode = (args.mode or "text").strip().lower()
    if mode not in ("text", "complete"):
        mode = "text"

    result = _fetch_markdown(url, mode)
    if not result.get("success"):
        return _fail(result.get("error", "抓取失败"))
    md = result.get("content") or ""
    if args.json:
        _print_json(
            {
                "url": url,
                "mode": mode,
                "length": len(md),
                "content": md,
                "engine": result.get("engine"),
            }
        )
        return 0
    print(md)
    return 0


def _fetch_markdown(url: str, mode: str = "text") -> Dict[str, Any]:
    """抓取网页并转 Markdown。

    优先复用内置 ``jarvis.jarvis_tools.read_webpage`` 的 Playwright 管线；
    Playwright 不可用时降级 requests + BeautifulSoup + markdownify。
    返回 ``{"success": bool, "content": str, "engine": str, "error": str}``。
    """
    try:
        from jarvis.jarvis_tools.read_webpage import WebpageTool
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"无法导入内置 read_webpage: {e}"}

    # 1) Playwright 路径：直接复用内置工具（CLI 下确认走本地输入）
    try:
        tool = WebpageTool()
        res = tool.execute({"url": url, "mode": mode})
        if isinstance(res, dict) and res.get("success"):
            return {
                "success": True,
                "content": res.get("stdout") or "",
                "engine": "playwright",
            }
        # 内置工具返回失败（如 Playwright 不可用），继续尝试降级
        _pw_err = (res or {}).get("stderr") if isinstance(res, dict) else None
    except Exception as e:  # noqa: BLE001
        _pw_err = str(e)

    # 2) 降级：requests + BeautifulSoup + markdownify
    try:
        import requests
        from bs4 import BeautifulSoup
        from markdownify import markdownify as md_convert
    except Exception as e:  # noqa: BLE001
        return {
            "success": False,
            "error": f"Playwright 与 requests 均不可用: {_pw_err}; {e}",
        }

    try:
        resp = requests.get(
            url,
            timeout=30,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/120.0 Safari/537.36"
                )
            },
        )
        resp.raise_for_status()
        html = resp.text
        if mode == "text":
            soup = BeautifulSoup(html, "lxml")
            for tag_name in ("style", "script", "noscript", "link", "meta", "head"):
                for tag in soup.find_all(tag_name):
                    tag.decompose()
            for tag in soup.find_all(True):
                for attr in ("style", "class", "id"):
                    if tag.has_attr(attr):
                        del tag[attr]
                for attr in [a for a in tag.attrs if a.startswith("data-")]:
                    del tag[attr]
            for a_tag in soup.find_all("a"):
                a_tag.unwrap()
            html = str(soup)
        content = md_convert(html, strip=["script", "style"])
        return {"success": True, "content": content, "engine": "requests"}
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"抓取失败: {e}"}


# ---------------------------------------------------------------------------
# 参数解析
# ---------------------------------------------------------------------------
def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hn",
        description="Hacker News 浏览与原文抓取 CLI（hackernews 插件提供）",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list", help="列出文章")
    p_list.add_argument(
        "--type",
        default="top",
        choices=["top", "new", "best", "ask", "show", "job", "poll"],
        help="分类，默认 top",
    )
    p_list.add_argument("--limit", type=int, default=20, help="条数，默认 20，最大 100")
    p_list.add_argument("--offset", type=int, default=0, help="分页起始下标，默认 0")
    p_list.add_argument(
        "--sort",
        default="default",
        choices=["default", "score", "comments", "time", "time_asc"],
        help="排序方式，默认 default",
    )
    p_list.add_argument("--json", action="store_true", help="以 JSON 输出")
    p_list.set_defaults(func=_cmd_list)

    p_item = sub.add_parser("item", help="查看单篇文章详情")
    p_item.add_argument("id", type=int, help="HN item id")
    p_item.add_argument("--no-comments", action="store_true", help="不拉取评论")
    p_item.add_argument("--max-comments", type=int, default=30, help="最多评论条数，默认 30")
    p_item.add_argument("--depth", type=int, default=2, help="评论树最大层级，默认 2")
    p_item.add_argument("--json", action="store_true", help="以 JSON 输出")
    p_item.set_defaults(func=_cmd_item)

    p_search = sub.add_parser("search", help="按关键词搜索")
    p_search.add_argument("query", help="搜索关键词")
    p_search.add_argument("--limit", type=int, default=20, help="条数，默认 20")
    p_search.add_argument(
        "--sort",
        default="relevance",
        choices=["relevance", "date", "score", "comments"],
        help="排序方式，默认 relevance",
    )
    p_search.add_argument("--json", action="store_true", help="以 JSON 输出")
    p_search.set_defaults(func=_cmd_search)

    p_fetch = sub.add_parser("fetch", help="抓取网页正文并转为 Markdown")
    p_fetch.add_argument("url", help="目标链接")
    p_fetch.add_argument(
        "--mode",
        default="text",
        choices=["text", "complete"],
        help="text=只提取文本（移除链接 URL）；complete=保留链接。默认 text",
    )
    p_fetch.add_argument("--max-chars", type=int, default=0, help="正文最大字符数，0 表示不截断")
    p_fetch.add_argument("--json", action="store_true", help="以 JSON 输出")
    p_fetch.set_defaults(func=_cmd_fetch)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        api = _load_api()
    except Exception as e:  # noqa: BLE001
        return _fail(f"加载插件 API 失败: {e}")
    try:
        return int(args.func(api, args) or 0)
    except KeyboardInterrupt:
        return 130
    except Exception as e:  # noqa: BLE001
        return _fail(f"执行异常: {e}")


if __name__ == "__main__":
    sys.exit(main())
