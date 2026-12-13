"""Hacker News 插件私有功能实现。

数据来源（与 skyfireitdiy/hacker_news_quick_read 一致）：
- 官方 Firebase API：https://hacker-news.firebaseio.com/v0
  - {type}.json         -> 文章 id 列表（topstories/newstories/beststories/askstories/showstories/jobstories）
  - item/{id}.json      -> 单条 item（story/comment/poll/job...）
- Algolia 搜索：https://hn.algolia.com/api/v1/search
- 原文正文抓取：标准库 urllib + 简易 HTML 转文本

所有函数返回 dict：{"success": bool, "data"/"message"/"error": ...}。
PUBLIC_FUNCTIONS 为 gateway 前端代理可调用的白名单。
"""

from __future__ import annotations

import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

FIREBASE_BASE = "https://hacker-news.firebaseio.com/v0"
ALGOLIA_SEARCH = "https://hn.algolia.com/api/v1/search"
ITEM_URL = "https://news.ycombinator.com/item?id={id}"
USER_AGENT = "Mozilla/5.0 (compatible; JarvisHackerNewsBot/1.0)"
TIMEOUT = 15

# 支持的列表类型 -> 说明
STORY_TYPES = {
    "top": ("topstories", "热门"),
    "new": ("newstories", "最新"),
    "best": ("beststories", "最佳"),
    "ask": ("askstories", "Ask HN"),
    "show": ("showstories", "Show HN"),
    "job": ("jobstories", "招聘"),
    "poll": ("pollstories", "投票"),
}


def _http_get_json(url: str) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _http_get_text(url: str) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
        },
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310
        raw = resp.read()
        charset = resp.headers.get_content_charset() or "utf-8"
    return raw.decode(charset, errors="replace")


def _fmt_time(ts: int | None) -> str:
    if not ts:
        return ""
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts))


def _story_type_key(story_type: str) -> str:
    key = (story_type or "top").strip().lower()
    if key in STORY_TYPES:
        return key
    # 兼容直接传 topstories 等
    for k, (api_name, _) in STORY_TYPES.items():
        if key == api_name:
            return k
    raise ValueError(f"不支持的类型: {story_type}，可选: {', '.join(STORY_TYPES)}")


def _summarize_item(item: dict | None) -> dict:
    if not item:
        return {}
    return {
        "id": item.get("id"),
        "title": item.get("title") or item.get("text", "")[:80],
        "type": item.get("type"),
        "url": item.get("url") or ITEM_URL.format(id=item.get("id")),
        "hn_url": ITEM_URL.format(id=item.get("id")),
        "by": item.get("by"),
        "score": item.get("score"),
        "comments": item.get("descendants", 0),
        "time": _fmt_time(item.get("time")),
        "timestamp": item.get("time"),
    }


# 列表排序方式 -> 说明（score/comments/time 为降序，time_asc 为升序）
SORT_MODES = {
    "default": "官方顺序",
    "score": "分数高→低",
    "comments": "评论多→少",
    "time": "最新发布",
    "time_asc": "最早发布",
}


def _sort_stories(stories: list[dict], sort: str) -> list[dict]:
    """按指定方式排序文章列表（纯函数，便于测试）。

    - default：保持官方列表顺序（不排序）
    - score / comments：降序，缺失值按 0 处理
    - time：按 timestamp 降序（最新在前）；time_asc：升序
    未知取值回退 default。
    """
    key = (sort or "default").strip().lower() or "default"
    if key not in SORT_MODES or key == "default":
        return stories
    if key == "score":
        return sorted(stories, key=lambda s: (s.get("score") or 0), reverse=True)
    if key == "comments":
        return sorted(stories, key=lambda s: (s.get("comments") or 0), reverse=True)
    if key in ("time", "time_asc"):
        # 无 timestamp 的条目统一置底，避免污染排序
        with_ts = [s for s in stories if s.get("timestamp")]
        without_ts = [s for s in stories if not s.get("timestamp")]
        with_ts.sort(key=lambda s: s.get("timestamp"), reverse=(key == "time"))
        return with_ts + without_ts
    return stories


def list_stories(
    story_type: str = "top", limit: int = 20, offset: int = 0, sort: str = "default"
) -> dict:
    """列出某分类文章（limit 上限 100，offset 为起始下标，sort 见 SORT_MODES）。

    说明：sort=default 时按官方列表顺序分页；其他排序方式需要拿到足够多的条目
    才能保证全局顺序正确，故会先抓取前 ``limit + offset`` 条（上限 200）再排序切片。
    """
    try:
        key = _story_type_key(story_type)
    except ValueError as e:
        return {"success": False, "error": str(e)}
    api_name, label = STORY_TYPES[key]
    limit = max(1, min(int(limit or 20), 100))
    offset = max(0, int(offset or 0))
    sort_key = (sort or "default").strip().lower() or "default"
    if sort_key not in SORT_MODES:
        sort_key = "default"
    try:
        ids = _http_get_json(f"{FIREBASE_BASE}/{api_name}.json") or []
        if sort_key == "default":
            picked = ids[offset : offset + limit]
        else:
            # 排序模式下先取前 fetch_n 条，排序后再按 offset/limit 切片
            fetch_n = min(len(ids), max(limit + offset, limit))
            fetch_n = min(fetch_n, 200)
            picked = ids[:fetch_n]
        if not picked:
            return {
                "success": True,
                "data": {
                    "type": key,
                    "label": label,
                    "total": len(ids),
                    "offset": offset,
                    "sort": sort_key,
                    "items": [],
                },
            }
        with ThreadPoolExecutor(max_workers=min(10, len(picked))) as pool:
            items = list(pool.map(lambda i: _http_get_json(f"{FIREBASE_BASE}/item/{i}.json"), picked))
        stories = [_summarize_item(it) for it in items if it]
        if sort_key != "default":
            stories = _sort_stories(stories, sort_key)[offset : offset + limit]
        return {
            "success": True,
            "data": {
                "type": key,
                "label": label,
                "total": len(ids),
                "offset": offset,
                "sort": sort_key,
                "items": stories,
            },
        }
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"获取列表失败: {e}"}


def _flatten_comments(kids: list[int], max_comments: int, depth_limit: int, base_depth: int = 0) -> list[dict]:
    """广度优先拉取评论，返回扁平列表（带 depth），最多 max_comments 条。

    注意：``max_comments`` 是「最多拉取多少条评论」，不是「最多访问多少个节点」。
    已删除/已死评论不占用配额，因此这里单独统计访问节点数（上限为配额的 3 倍），
    避免整页都是 deleted 时提前中止、返回空列表。
    """
    out: list[dict] = []
    if not kids:
        return out
    max_comments = max(1, int(max_comments or 30))
    visit_budget = max_comments * 3
    visited = 0
    frontier = [(kid, base_depth) for kid in kids]
    while frontier and len(out) < max_comments and visited < visit_budget:
        room = min(max_comments - len(out), visit_budget - visited, len(frontier))
        batch = frontier[:room]
        frontier = frontier[len(batch):]
        visited += len(batch)
        with ThreadPoolExecutor(max_workers=min(10, len(batch))) as pool:
            items = list(pool.map(lambda pair: (pair[1], _http_get_json(f"{FIREBASE_BASE}/item/{pair[0]}.json")), batch))
        for depth, it in items:
            if not it or it.get("deleted") or it.get("dead"):
                continue
            out.append(
                {
                    "id": it.get("id"),
                    "by": it.get("by"),
                    "depth": depth,
                    "time": _fmt_time(it.get("time")),
                    "text": _strip_html(it.get("text", "")),
                    "kids": it.get("kids") or [],
                }
            )
            if depth + 1 < depth_limit:
                frontier.extend((k, depth + 1) for k in (it.get("kids") or []))
    return out


def get_item(item_id: int, with_comments: bool = True, max_comments: int = 30, depth: int = 2) -> dict:
    """获取文章详情，可选附带评论树（扁平化，带 depth 缩进）。"""
    try:
        item_id = int(item_id)
    except (TypeError, ValueError):
        return {"success": False, "error": "item_id 必须是整数"}
    try:
        item = _http_get_json(f"{FIREBASE_BASE}/item/{item_id}.json")
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"获取文章失败: {e}"}
    if not item:
        return {"success": False, "error": f"文章 {item_id} 不存在"}
    story = _summarize_item(item)
    story["text"] = _strip_html(item.get("text", ""))
    story["comment_list"] = []
    if with_comments and item.get("kids"):
        try:
            story["comment_list"] = _flatten_comments(
                item["kids"], max(1, min(int(max_comments or 30), 200)), max(1, min(int(depth or 2), 6))
            )
        except Exception as e:  # noqa: BLE001
            story["comment_list"] = []
            story["comment_error"] = str(e)
    return {"success": True, "data": story}


def search_stories(query: str, limit: int = 20, sort: str = "relevance") -> dict:
    """用 Algolia 搜索 HN 文章；sort 可选 relevance/date。"""
    if not query or not str(query).strip():
        return {"success": False, "error": "query 不能为空"}
    limit = max(1, min(int(limit or 20), 100))
    endpoint = "search" if (sort or "relevance") != "date" else "search_by_date"
    params = urllib.parse.urlencode(
        {"query": query, "tags": "story", "hitsPerPage": limit, "page": 0},
    )
    url = f"https://hn.algolia.com/api/v1/{endpoint}?{params}"
    try:
        data = _http_get_json(url)
        hits = data.get("hits") or []
        items = []
        for h in hits:
            items.append(
                {
                    "id": h.get("objectID"),
                    "title": h.get("title") or h.get("story_title") or "",
                    "url": h.get("url") or ITEM_URL.format(id=h.get("objectID")),
                    "hn_url": ITEM_URL.format(id=h.get("objectID")),
                    "by": h.get("author"),
                    "score": h.get("points"),
                    "comments": h.get("num_comments", 0),
                    "time": (h.get("created_at") or "").replace("T", " ").replace("Z", ""),
                    "timestamp": None,
                }
            )
        return {"success": True, "data": {"query": query, "nb_hits": data.get("nbHits"), "items": items}}
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"搜索失败: {e}"}


def fetch_article(url: str, max_chars: int = 8000) -> dict:
    """抓取文章原文链接的正文文本（去脚本/样式，压缩空白）。"""
    if not url:
        return {"success": False, "error": "url 不能为空"}
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return {"success": False, "error": "仅支持 http/https 链接"}
    try:
        page = _http_get_text(url)
    except urllib.error.HTTPError as e:
        return {"success": False, "error": f"抓取失败: HTTP {e.code}"}
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"抓取失败: {e}"}
    text = _html_to_text(page)
    truncated = False
    if max_chars and len(text) > int(max_chars):
        text = text[: int(max_chars)]
        truncated = True
    return {"success": True, "data": {"url": url, "content": text, "truncated": truncated, "length": len(text)}}


# ---------- HTML 处理 ----------
_TAG_RE = re.compile(r"<[^>]+>")
_SCRIPT_RE = re.compile(r"<(script|style|noscript|template)\b[^>]*>.*?</\1>", re.S | re.I)
_WS_RE = re.compile(r"[ \t\r\f\v]+")
_MULTI_NL_RE = re.compile(r"\n{3,}")


def _strip_html(s: str) -> str:
    """HN 的 text 字段是转义后的 HTML 片段，转为纯文本。"""
    if not s:
        return ""
    s = s.replace("<p>", "\n\n").replace("</p>", "")
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = _TAG_RE.sub("", s)
    return html.unescape(s).strip()


def _html_to_text(page: str) -> str:
    page = _SCRIPT_RE.sub(" ", page)
    page = re.sub(r"<(br|/p|/div|/li|/h[1-6]|/tr)\s*/?>", "\n", page, flags=re.I)
    page = _TAG_RE.sub(" ", page)
    page = html.unescape(page)
    page = _WS_RE.sub(" ", page)
    lines = [ln.strip() for ln in page.split("\n")]
    text = "\n".join(ln for ln in lines if ln)
    return _MULTI_NL_RE.sub("\n\n", text).strip()


def digest(period: str = "day", limit: int = 30) -> dict:
    """为前端「总结」准备数据：抓取指定时间窗口内的高分 HN 文章列表。

    period: day / week / month，窗口内按分数取前 limit 条。
    数据来源：Algolia search_by_date（tags=story），按时间过滤 + 按 points 排序。
    返回 {"success": True, "data": {"period", "since", "items": [...]}}，供 Agent 提炼关键信息。
    """
    period = (period or "day").strip().lower()
    windows = {"day": 24 * 3600, "week": 7 * 24 * 3600, "month": 30 * 24 * 3600}
    if period not in windows:
        return {"success": False, "error": f"不支持的周期: {period}，可选 day/week/month"}
    limit = max(1, min(int(limit or 30), 100))
    now = int(time.time())
    since = now - windows[period]
    params = urllib.parse.urlencode(
        {
            "tags": "story",
            "numericFilters": f"created_at_i>{since}",
            "hitsPerPage": min(1000, max(limit * 4, 100)),
            "page": 0,
        }
    )
    url = f"https://hn.algolia.com/api/v1/search?{params}"
    try:
        data = _http_get_json(url)
    except Exception as e:  # noqa: BLE001
        return {"success": False, "error": f"获取周期数据失败: {e}"}
    hits = data.get("hits") or []
    # 按分数降序，取前 limit 条
    hits.sort(key=lambda h: (h.get("points") or 0), reverse=True)
    items = []
    for h in hits[:limit]:
        items.append(
            {
                "id": h.get("objectID"),
                "title": h.get("title") or "",
                "url": h.get("url") or ITEM_URL.format(id=h.get("objectID")),
                "hn_url": ITEM_URL.format(id=h.get("objectID")),
                "by": h.get("author"),
                "score": h.get("points"),
                "comments": h.get("num_comments", 0),
                "time": (h.get("created_at") or "").replace("T", " ").replace("Z", ""),
            }
        )
    return {
        "success": True,
        "data": {
            "period": period,
            "since": _fmt_time(since),
            "until": _fmt_time(now),
            "total": len(hits),
            "items": items,
        },
    }


def ui_list(
    story_type: str = "top", limit: int = 20, offset: int = 0, sort: str = "default"
) -> dict:
    """前端列表（与 list_stories 等价，供插件前端代理调用）。

    sort: default（官方顺序）/ score（分数）/ comments（评论数）/ time（最新）/ time_asc（最早）
    """
    return list_stories(story_type=story_type, limit=limit, offset=offset, sort=sort)


def ui_item(item_id: int, with_comments: bool = True, max_comments: int = 30, depth: int = 2) -> dict:
    """前端详情（与 get_item 等价）。"""
    return get_item(item_id, with_comments=with_comments, max_comments=max_comments, depth=depth)


def ui_search(query: str, limit: int = 20, sort: str = "relevance") -> dict:
    """前端搜索（与 search_stories 等价）。

    sort: relevance（相关度）/ date（时间新→旧）/ score（分数）/ comments（评论数）
    """
    if (sort or "").strip().lower() in ("score", "comments"):
        # Algolia 搜索只支持 relevance/date，其余排序在本地结果上做
        res = search_stories(query, limit=limit, sort="relevance")
        if not res.get("success"):
            return res
        data = res.get("data") or {}
        data["items"] = _sort_stories(data.get("items") or [], sort)
        data["sort"] = (sort or "").strip().lower()
        return {"success": True, "data": data}
    return search_stories(query, limit=limit, sort=sort)


def fetch_markdown(url: str, mode: str = "text", max_chars: int = 0) -> dict:
    """抓取网页正文并转为 Markdown（前端「点击条目查看原文」用）。

    与 ``hn fetch`` CLI 共用同一套转换逻辑，但**不实例化**内置
    ``WebpageTool``：其 ``__init__`` 在 Playwright 缺失时会调用
    ``user_confirm``，而本函数运行在 gateway 进程（无当前 Agent、无终端），
    确认会阻塞。因此这里直接复用 ``read_webpage`` 模块的 HTML→Markdown 管线，
    Playwright 可用时自行启动无头浏览器，不可用时降级 requests。

    参数:
        url: 目标链接
        mode: text（移除链接 URL，只保留文字）/ complete（保留链接）
        max_chars: 正文最大字符数，0 表示不截断

    返回:
        {"success": True, "data": {"url", "content", "length", "truncated", "engine"}}
        或 {"success": False, "error": "..."}
    """
    if not url:
        return {"success": False, "error": "url 不能为空"}
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return {"success": False, "error": "仅支持 http/https 链接"}
    mode = (mode or "text").strip().lower()
    if mode not in ("text", "complete"):
        mode = "text"

    content, engine, err = _fetch_html_to_markdown(url, mode)
    if content is None:
        return {"success": False, "error": err or "抓取失败"}
    # 抓取成功但正文为空（纯 JS 站点、视频页、跳转页等）：视为失败，
    # 让前端落到「抓取失败」分支（可提示查看 HN 评论），而不是展示空白页。
    if not str(content).strip():
        return {"success": False, "error": f"页面无可提取正文（{engine or 'unknown'}）"}
    truncated = False
    if max_chars and len(content) > int(max_chars):
        content = content[: int(max_chars)]
        truncated = True
    return {
        "success": True,
        "data": {
            "url": url,
            "content": content,
            "length": len(content),
            "truncated": truncated,
            "engine": engine,
        },
    }


def _fetch_html_to_markdown(url: str, mode: str) -> tuple:
    """抓取网页并转 Markdown，返回 (content|None, engine, error)。

    优先 Playwright（支持 JS 渲染），失败降级 requests。不实例化 WebpageTool，
    避免其 __init__ 在 gateway 进程里触发 user_confirm 阻塞。
    """
    # 1) Playwright 路径
    try:
        from jarvis.jarvis_tools import read_webpage as _rw

        if _rw.sync_playwright is not None:
            with _rw.sync_playwright() as p:  # type: ignore[misc]
                browser = p.chromium.launch(headless=True)
                try:
                    page = browser.new_page()
                    page.set_default_timeout(30000)
                    page.goto(url, wait_until="networkidle")
                    html = page.content()
                finally:
                    browser.close()
            if mode == "text":
                html = _rw.WebpageTool._process_html_for_text_mode(html)
            from markdownify import markdownify as _md

            md = _md(html, strip=["script", "style"])
            if str(md).strip():
                return md, "playwright", ""
            # 页面渲染后正文为空（纯 JS/视频/跳转页）：继续走 requests 降级再试一次
            pw_err = "playwright 抓取到空正文"
    except Exception as e:  # noqa: BLE001
        pw_err = f"playwright 抓取失败: {e}"
    else:
        pw_err = "playwright 不可用"

    # 2) 降级：requests + BeautifulSoup + markdownify
    try:
        import requests
        from bs4 import BeautifulSoup
        from markdownify import markdownify as _md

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
        return _md(html, strip=["script", "style"]), "requests", ""
    except Exception as e:  # noqa: BLE001
        return None, "", f"{pw_err}; requests 降级也失败: {e}"


PUBLIC_FUNCTIONS = [
    "list_stories",
    "get_item",
    "search_stories",
    "fetch_article",
    "fetch_markdown",
    "digest",
    "ui_list",
    "ui_item",
    "ui_search",
]
