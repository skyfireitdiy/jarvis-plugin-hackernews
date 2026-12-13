# Hacker News 助手（hackernews）

Jarvis 外部插件：浏览 [Hacker News](https://news.ycombinator.com) 文章。

数据来源与接口用法参考 [`skyfireitdiy/hacker_news_quick_read`](https://github.com/skyfireitdiy/hacker_news_quick_read)：

- 官方 Firebase API：`https://hacker-news.firebaseio.com/v0`
  - `{type}.json`：文章 id 列表（`topstories` / `newstories` / `beststories` / `askstories` / `showstories` / `jobstories` / `pollstories`）
  - `item/{id}.json`：单条 item（story / comment / poll / job…）
- 搜索：`https://hn.algolia.com/api/v1/search`（`search_by_date` 按时间排序）
- 原文抓取：标准库 `urllib` + 简易 HTML 转纯文本

## 提供的能力

Agent 工具 `hackernews`（`tools/hackernews.py`，薄封装 `plugin/api.py`）：

| action | 说明 | 主要参数 |
| --- | --- | --- |
| `list` | 列出分类文章 | `type`=top/new/best/ask/show/job/poll，`limit`（≤100），`offset` |
| `item` | 文章详情 + 评论树 | `id`，`with_comments`，`max_comments`（≤200），`depth`（≤6） |
| `search` | 关键词搜索 | `query`，`limit`，`sort`=relevance/date |
| `fetch` | 抓取原文正文 | `url`，`max_chars` |

配套规则 `rules/hackernews.md`：用户提到 HN / Hacker News / harkernews 时引导使用本工具。

## 前端侧边栏

插件自带侧边栏视图（`frontend/sidebar_view.js`，在 `config.yaml` 的 `frontend.sidebar_views` 声明），
在 Jarvis 工作区侧边栏点击「Hacker News」图标即可使用：

- 分类标签切换（热门 / 最新 / 最佳 / Ask / Show / 招聘 / 投票），支持「加载更多」分页；
- 关键词搜索（Algolia）；
- 点击条目查看详情与评论树；
- **AI 总结**：一键「今日 / 本周 / 本月」，抓取时间窗口内的高分文章并自动创建 Agent 提炼关键信息。

前端通过 gateway 的 `/api/plugins/{node}/function-call` 调用 `plugin/api.py` 中
`PUBLIC_FUNCTIONS` 白名单内的 `ui_list` / `ui_item` / `ui_search` / `digest`，
不经过 ToolRegistry，也不暴露给 Agent。

## 示例

```
看看 HN 热门
HN 最新 20 条
HN 搜索 rust
查看 HN 文章 50873078 的评论
```

## 说明

- 纯标准库实现，无第三方依赖，无需 API Key。
- 评论抓取为广度优先、限量拉取，避免大帖请求过多。
