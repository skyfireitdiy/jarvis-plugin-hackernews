# Hacker News 助手（hackernews）

Jarvis 外部插件：浏览 [Hacker News](https://news.ycombinator.com) 文章。

数据来源与接口用法参考 [`skyfireitdiy/hacker_news_quick_read`](https://github.com/skyfireitdiy/hacker_news_quick_read)：

- 官方 Firebase API：`https://hacker-news.firebaseio.com/v0`
  - `{type}.json`：文章 id 列表（`topstories` / `newstories` / `beststories` / `askstories` / `showstories` / `jobstories` / `pollstories`）
  - `item/{id}.json`：单条 item（story / comment / poll / job…）
- 搜索：`https://hn.algolia.com/api/v1/search`（`search_by_date` 按时间排序）
- 原文抓取：内置 `read_webpage` 的 Playwright 管线（支持 JS 渲染），不可用时降级 requests

## 设计：CLI + rule（不注册 Agent 工具）

本插件**不提供 `tools/` 下的 Agent 工具**——工具会注册进每个 Agent 的工具列表，
污染所有 Agent。改为：

- **CLI**：`plugin/hn_cli.py`，安装时经 `hooks.post-install: uv tool install -e .`
  注册为全局命令 `hn`。Agent 通过 `execute_script` 调用。
- **rule**：`rules/hackernews.md` 指导 Agent 何时用 `hn`、怎么用。
- **前端**：经 `plugin/api.py` 的 `PUBLIC_FUNCTIONS`（`function-call`）调用，
  不经过 ToolRegistry，也不暴露给 Agent。

## CLI 用法

```bash
hn list                                   # 热门（top），默认 20 条
hn list --type new --limit 30             # 最新 30 条
hn list --type best --sort score          # 最佳，按分数排序
hn list --type ask|show|job|poll          # 其它分类
hn list --offset 20                       # 分页
hn item <id>                              # 文章详情 + 评论树
hn item <id> --no-comments                # 只看详情
hn item <id> --max-comments 10 --depth 1  # 收敛评论
hn search "rust async"                    # 关键词搜索
hn search "llm" --sort date --limit 10    # 按时间排序
hn fetch <url>                            # 抓取原文并转为 Markdown
hn fetch <url> --mode complete            # 保留链接
```

- `list --type`：`top`（默认）/`new`/`best`/`ask`/`show`/`job`/`poll`
- `list --sort`：`default`/`score`/`comments`/`time`/`time_asc`
- `search --sort`：`relevance`（默认）/`date`/`score`/`comments`
- `fetch --mode`：`text`（默认，移除链接 URL）/`complete`（保留链接）
- 任意子命令加 `--json` 输出结构化 JSON

若 `hn` 命令不存在（安装钩子未生效），手动执行：

```bash
cd ~/.jarvis/plugins/hackernews && uv tool install -e . --force
```

## 前端侧边栏

插件自带侧边栏视图（`frontend/sidebar_view.js`，在 `config.yaml` 的 `frontend.sidebar_views` 声明），
在 Jarvis 工作区侧边栏点击「Hacker News」图标即可使用：

- 分类标签切换（热门 / 最新 / 最佳 / Ask / Show / 招聘），支持「加载更多」分页；
- 关键词搜索（Algolia）；
- 点击条目后，原文正文 + HN 评论 + 操作按钮全部在工作区 pane（`plugin-pane:article`）内展示
  （`window.__jarvisOpenPane`，已存在则复用激活，否则分割出新 pane，不覆盖当前内容）；
- pane 工具条：打开原文 / HN 讨论、重新抓取、复制文字、复制链接、导出图片、导出 PDF、
  **AI 分析**（把条目信息 + 正文与评论裁剪后交给 Agent，默认打开极速模式）；
- **AI 总结**：一键「今日 / 本周 / 本月」，抓取时间窗口内的高分文章并自动创建 Agent 提炼关键信息；
- **翻译（纯前端）**：侧边栏列表标题、pane 正文、评论均可一键译成中文，随时切回原文；
  可切换翻译源（Google / MyMemory）。

### 翻译（纯前端实现）

翻译逻辑全部在 `frontend/translate.js` 内，由浏览器直连第三方翻译 API，
**不经过插件后端**（`plugin/api.py` 未改动、未新增 `PUBLIC_FUNCTIONS`）：

- 入口：侧边栏与 pane 工具条上的「译文 / 原文」开关 + 翻译源下拉；
- 覆盖范围：列表标题、正文（整篇 Markdown，译文仍按 Markdown 渲染）、当前可见评论（分页内）；
- 批量：多条文本用分隔符拼成一次请求，再拆回；超长文本按 `maxChars` 自动切块后拼回；
- 缓存：按 `翻译源 + 目标语言 + 原文` 缓存译文（上限 2000 条），重复查看不再请求；
- 导出/复制跟随当前显示内容（开译文则导出译文）；
- 翻译源（可在下拉里选，也可自动降级）：
  - `google`（默认）：`translate.googleapis.com` gtx 端点，单次上限 4000 字符；
  - `google_clients5`：同域另一个端点（Edge 浏览器翻译用的），配额通道与 gtx 独立；
  - `simplytranslate_iciba`：`simplytranslate.org` 的 iciba 引擎，无配额，单次 1800 字符；
  - `mymemory`：`api.mymemory.translated.net`，单次 250 字符，有每日配额；
- **自动降级**：主源被限流时（Google 会 302 跳 `google.com/sorry` 验证页，或直接 429/403）
  按 `google_clients5 → google → simplytranslate_iciba → mymemory` 顺序自动换源重试，
  工具条会提示「「Google 翻译」不可用，已自动改用「…」」；全部不可用才报错并回退原文；
- 译文异常检测：MyMemory 长文本会「成功但返回被截断的译文」（status 仍 200），
  已按长度比识别为失败并换源，避免残缺译文写进缓存；
- 偏好（开关 / 翻译源 / 目标语言）存 localStorage：`jarvis_hn_translate_enabled` /
  `jarvis_hn_translate_source` / `jarvis_hn_translate_lang`；
- 失败时回退显示原文并在工具条提示错误，不影响正常浏览。

前端通过 gateway 的 `/api/plugins/{node}/function-call` 调用 `plugin/api.py` 中
`PUBLIC_FUNCTIONS` 白名单内的 `ui_list` / `ui_item` / `ui_search` / `digest` / `fetch_markdown`，
不经过 ToolRegistry，也不暴露给 Agent。

## 示例

```
看看 HN 热门
HN 最新 20 条
HN 搜索 rust
查看 HN 文章 50873078 的评论
```

## 说明

- 列表/详情/搜索为纯标准库实现，无第三方依赖，无需 API Key。
- `hn fetch` 抓原文依赖 Playwright（首次运行会询问是否安装）；拒绝时降级 requests，
  无法获取 JS 动态渲染内容。
- 评论抓取为广度优先、限量拉取，避免大帖请求过多。
