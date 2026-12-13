---
name: hackernews_rule
description: 当用户想查看/浏览/搜索 Hacker News（HN、harkernews、news.ycombinator.com）文章时触发。关键词：Hacker News、HN、harkernews、看看 HN 热门、HN 最新、HN 搜索、查看 HN 文章。
license: MIT
---
# Hacker News 浏览规则

用户想查看 Hacker News 内容时，使用本插件提供的 **`hn` 命令行工具**（经 `execute_script` 调用），
不要自己去爬网页。

插件安装时会经 `uv tool install -e` 把 CLI 注册为全局命令 `hn`（可编辑安装，指向插件目录，
源码更新即时生效）。若命令不存在，说明安装钩子未生效，可手动执行：
```bash
cd ~/.jarvis/plugins/hackernews && uv tool install -e . --force
```

## 命令速查

```bash
hn list                                   # 热门（top），默认 20 条
hn list --type new --limit 30             # 最新 30 条
hn list --type best --sort score          # 最佳，按分数排序
hn list --type ask                        # Ask HN
hn list --type show                       # Show HN
hn list --type job                        # 招聘
hn list --offset 20                       # 分页（跳过前 20 条）
hn item <id>                              # 文章详情 + 评论树
hn item <id> --no-comments                # 只看详情，不拉评论
hn item <id> --max-comments 10 --depth 1  # 评论多时收敛
hn search "rust async"                    # 关键词搜索
hn search "llm" --sort date --limit 10    # 按时间排序
hn fetch <url>                            # 抓取原文并转为 Markdown
hn fetch <url> --mode complete            # 保留链接
```

- `list --type`：`top`（默认）/`new`/`best`/`ask`/`show`/`job`/`poll`
- `list --sort`：`default`（官方顺序）/`score`/`comments`/`time`/`time_asc`
- `search --sort`：`relevance`（默认）/`date`/`score`/`comments`
- `fetch --mode`：`text`（默认，移除链接 URL）/`complete`（保留链接）
- 任意子命令加 `--json` 输出结构化 JSON（便于程序化处理）

## 行为约定

- 用户只说「看看 HN」→ `hn list`，返回前 20 条要点。
- 用户要「最新 / Ask HN / Show HN / 招聘」→ 对应 `--type`。
- 用户要「某篇文章的评论/讨论」→ 先 `hn list` 或 `hn search` 拿到 id，再 `hn item <id>`。
- 用户要「文章讲了什么」→ 先 `hn item <id>` 拿 `url`，再 `hn fetch <url>` 抓正文，再总结。
- 结果以 Markdown 列表呈现（标题、分数、评论数、作者、时间、链接），简洁不堆砌。
- 网络失败时如实说明 stderr 错误，不要编造文章内容。
- `hn fetch` 首次运行若 Playwright 未安装会询问是否安装（默认 Y）；用户拒绝时会自动降级
  requests（无法获取 JS 动态渲染内容），此时应说明内容可能不完整。
