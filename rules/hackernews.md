---
name: hackernews_rule
description: 当用户想查看/浏览/搜索 Hacker News（HN、harkernews、news.ycombinator.com）文章时触发。关键词：Hacker News、HN、harkernews、看看 HN 热门、HN 最新、HN 搜索、查看 HN 文章。
---

# Hacker News 浏览规则

用户想查看 Hacker News 内容时，使用 `hackernews` 工具（本插件提供），不要自己去爬网页。

## 工具用法

- **列表**：`action=list`，`type` 取 `top`（热门，默认）/`new`（最新）/`best`（最佳）/`ask`（Ask HN）/`show`（Show HN）/`job`（招聘）/`poll`（投票）；`limit` 默认 20（最大 100），`offset` 分页。
- **详情**：`action=item`，传 `id`；默认拉取评论（`with_comments=true`，`max_comments=30`，`depth=2`），评论多时调小。
- **搜索**：`action=search`，传 `query`；`sort=relevance`（默认）或 `date`。
- **抓原文**：`action=fetch`，传文章 `url`（item 结果里的 `url` 字段），`max_chars` 默认 8000。

## 行为约定

- 用户只说「看看 HN」→ 用 `list` + `type=top`，返回前 20 条要点。
- 用户要「最新/Ask HN/Show HN/招聘」→ 对应 `type`。
- 用户要「某篇文章的评论/讨论」→ 先 `list` 或 `search` 拿到 id，再 `item`。
- 用户要「文章讲了什么」→ 先 `item` 拿 `url`，再 `fetch` 抓正文，再总结。
- 结果以 Markdown 列表呈现（标题、分数、评论数、作者、时间、链接），简洁不堆砌。
- 网络失败时如实说明错误，不要编造文章内容。
