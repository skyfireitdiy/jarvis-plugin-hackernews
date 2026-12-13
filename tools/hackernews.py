"""hackernews 工具：浏览 Hacker News（news.ycombinator.com）。

基于官方 Firebase API（https://hacker-news.firebaseio.com/v0），
接口用法参考 skyfireitdiy/hacker_news_quick_read。
本工具是 plugin/api.py 的薄封装：解析参数、调用私有功能、格式化输出。
返回 {"success": bool, "stdout": str, "stderr": str}。
"""

from __future__ import annotations

import importlib.util
import os
import sys
from typing import Any


def _api_path() -> str:
    return os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "plugin", "api.py"
    )


def _load_api():
    """按文件路径加载 plugin/api.py（plugin/ 不在 sys.path）。

    注意：每次调用都重新加载，不复用 sys.modules 中的旧模块。
    原因：gateway 的插件私有功能层（NodeConnectionManager._load_plugin_api）
    也把 api.py 注册为 ``plugin_api_<name>`` 并常驻进程；若本工具缓存模块对象，
    插件升级/修改 api.py 后进程内仍是旧代码，会出现
    ``module 'hackernews_plugin_api' has no attribute 'fetch_article'`` 这类
    属性缺失错误。重新加载可保证工具始终与磁盘上的 api.py 一致。
    """
    api_path = _api_path()
    spec = importlib.util.spec_from_file_location("hackernews_plugin_api", api_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"无法加载插件 API: {api_path}")
    module = importlib.util.module_from_spec(spec)
    # 先注册再执行，兼容模块内部可能的自引用；执行完覆盖为最新对象
    sys.modules["hackernews_plugin_api"] = module
    spec.loader.exec_module(module)
    return module


def _get_api_func(api: Any, name: str):
    """取 api 模块中的函数；缺失时强制重新加载一次（自愈旧模块缓存）。"""
    fn = getattr(api, name, None)
    if callable(fn):
        return fn
    fresh = _load_api()
    fn = getattr(fresh, name, None)
    if callable(fn):
        return fn
    return None


def _fmt_story_line(idx: int, it: dict) -> str:
    title = it.get("title") or "(无标题)"
    score = it.get("score")
    score_s = f"{score}分" if score is not None else "-"
    return (
        f"{idx}. [{title}]({it.get('url')})\n"
        f"   id={it.get('id')} · {score_s} · {it.get('comments', 0)} 评论 · "
        f"by {it.get('by') or '-'} · {it.get('time') or ''}"
    )


class HackernewsTool:
    name = "hackernews"
    description = (
        "浏览 Hacker News（news.ycombinator.com）。action 可选：\n"
        "- list：列出文章（type=top/new/best/ask/show/job/poll，limit 条数，offset 分页）\n"
        "- item：查看单篇文章详情（id，可选 with_comments/max_comments/depth 拉评论）\n"
        "- search：按关键词搜索文章（query，可选 limit/sort=relevance|date）\n"
        "- fetch：抓取文章原文正文（url，可选 max_chars）\n"
        "用户说「看看 HN 热门」「HN 搜索 xxx」「查看 HN 文章」等时使用。"
    )
    parameters = {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["list", "item", "search", "fetch"],
                "description": "操作类型：list 列表 / item 详情 / search 搜索 / fetch 抓原文",
            },
            "type": {
                "type": "string",
                "enum": ["top", "new", "best", "ask", "show", "job", "poll"],
                "description": "list 时的分类，默认 top（热门）",
            },
            "limit": {"type": "integer", "description": "返回条数，默认 20，最大 100"},
            "offset": {"type": "integer", "description": "list 分页起始下标，默认 0"},
            "id": {"type": "integer", "description": "item 时的文章 id（HN item id）"},
            "with_comments": {"type": "boolean", "description": "item 时是否拉取评论，默认 true"},
            "max_comments": {"type": "integer", "description": "item 时最多拉取评论条数，默认 30，最大 200"},
            "depth": {"type": "integer", "description": "item 时评论树最大层级，默认 2，最大 6"},
            "query": {"type": "string", "description": "search 时的搜索关键词"},
            "sort": {
                "type": "string",
                "enum": [
                    "relevance",
                    "date",
                    "score",
                    "comments",
                    "default",
                    "time",
                    "time_asc",
                ],
                "description": "排序：list 用 default/score/comments/time/time_asc；search 用 relevance/date/score/comments",
            },
            "url": {"type": "string", "description": "fetch 时的目标链接"},
            "max_chars": {"type": "integer", "description": "fetch 时正文最大字符数，默认 8000"},
        },
        "required": ["action"],
    }

    @staticmethod
    def check() -> bool:
        """无外部依赖，始终可用（需要网络）。"""
        return True

    def execute(self, args: dict) -> dict:
        try:
            api = _load_api()
            action = (args or {}).get("action", "list")

            def _fn(name: str):
                f = _get_api_func(api, name)
                if f is None:
                    raise RuntimeError(
                        f"插件 API 缺少函数 {name}，请检查 plugin/api.py 是否完整"
                    )
                return f

            if action == "list":
                res = _fn("list_stories")(
                    story_type=args.get("type", "top"),
                    limit=args.get("limit", 20),
                    offset=args.get("offset", 0),
                    sort=args.get("sort", "default"),
                )
                return self._render_list(res)
            if action == "item":
                if args.get("id") is None:
                    return {"success": False, "stdout": "", "stderr": "item 操作需要 id"}
                res = _fn("get_item")(
                    args["id"],
                    with_comments=args.get("with_comments", True),
                    max_comments=args.get("max_comments", 30),
                    depth=args.get("depth", 2),
                )
                return self._render_item(res)
            if action == "search":
                res = _fn("search_stories")(
                    args.get("query", ""),
                    limit=args.get("limit", 20),
                    sort=args.get("sort", "relevance"),
                )
                return self._render_search(res)
            if action == "fetch":
                res = _fn("fetch_article")(
                    args.get("url", ""), max_chars=args.get("max_chars", 8000)
                )
                return self._render_fetch(res)
            return {"success": False, "stdout": "", "stderr": f"未知 action: {action}"}
        except Exception as e:  # noqa: BLE001
            return {"success": False, "stdout": "", "stderr": f"执行异常: {e}"}

    # ---------- 渲染 ----------
    @staticmethod
    def _render_list(res: dict) -> dict:
        if not res.get("success"):
            return {"success": False, "stdout": "", "stderr": res.get("error", "获取失败")}
        data = res["data"]
        items = data.get("items") or []
        lines = [f"# Hacker News · {data.get('label')}（共 {data.get('total')} 条，offset={data.get('offset')}）", ""]
        for i, it in enumerate(items, 1):
            lines.append(_fmt_story_line(i, it))
        if not items:
            lines.append("（无数据）")
        return {"success": True, "stdout": "\n".join(lines), "stderr": ""}

    @staticmethod
    def _render_item(res: dict) -> dict:
        if not res.get("success"):
            return {"success": False, "stdout": "", "stderr": res.get("error", "获取失败")}
        d = res["data"]
        lines = [
            f"# {d.get('title')}",
            f"- id: {d.get('id')} · 类型: {d.get('type')} · {d.get('score')} 分 · {d.get('comments')} 评论",
            f"- 作者: {d.get('by')} · {d.get('time')}",
            f"- 原文: {d.get('url')}",
            f"- HN 讨论: {d.get('hn_url')}",
        ]
        if d.get("text"):
            lines += ["", "## 正文/描述", d["text"]]
        comments = d.get("comment_list")
        if comments is not None:
            lines += ["", f"## 评论（{len(comments)} 条）"]
            for c in comments:
                indent = "  " * int(c.get("depth", 0))
                text = (c.get("text") or "").replace("\n", " ")
                if len(text) > 300:
                    text = text[:300] + "…"
                lines.append(f"{indent}- **{c.get('by') or '-'}**（{c.get('time')}）: {text}")
            if d.get("comment_error"):
                lines.append(f"（部分评论获取失败: {d['comment_error']}）")
        return {"success": True, "stdout": "\n".join(lines), "stderr": ""}

    @staticmethod
    def _render_search(res: dict) -> dict:
        if not res.get("success"):
            return {"success": False, "stdout": "", "stderr": res.get("error", "搜索失败")}
        data = res["data"]
        items = data.get("items") or []
        lines = [f"# HN 搜索「{data.get('query')}」（命中 {data.get('nb_hits')} 条，返回 {len(items)} 条）", ""]
        for i, it in enumerate(items, 1):
            lines.append(_fmt_story_line(i, it))
        if not items:
            lines.append("（无结果）")
        return {"success": True, "stdout": "\n".join(lines), "stderr": ""}

    @staticmethod
    def _render_fetch(res: dict) -> dict:
        if not res.get("success"):
            return {"success": False, "stdout": "", "stderr": res.get("error", "抓取失败")}
        d = res["data"]
        tail = "\n\n（内容已截断）" if d.get("truncated") else ""
        return {
            "success": True,
            "stdout": f"# 原文正文（{d.get('url')}，{d.get('length')} 字）\n\n{d.get('content')}{tail}",
            "stderr": "",
        }
