// hackernews 插件前端侧边栏视图。
// 约定：纯浏览器 ES module，用 window.Vue 渲染，导出 default 组件，不 import 'vue'。
// 功能：
//   1. 浏览 HN 文章列表（top/new/best/ask/show/job/poll 分类），支持分页加载；
//   2. 关键词搜索；
//   3. 查看文章详情（含评论树）；
//   4. 「总结」：按 日/周/月 抓取高分文章，创建 Agent 提炼关键信息
//      （复用宿主 __jarvisOpenCreateAgentModal 预填提示词，用户确认后创建）。
//   5. 每条文章右侧「AI 总结」：创建 Agent 阅读该篇文章（含评论）并输出结构化总结。
// 认证：所有读写经宿主 window.__jarvisFetch，通过插件功能代理端点
//       /api/plugins/{node}/function-call 调用插件私有功能层（plugin/api.py）。
const PLUGIN = "hackernews";
// 轮询间隔（毫秒）——仅用于「总结」后不自动刷新，这里不做轮询。
// 分类标签
const TABS = [
  { key: "top", label: "热门" },
  { key: "new", label: "最新" },
  { key: "best", label: "最佳" },
  { key: "ask", label: "Ask" },
  { key: "show", label: "Show" },
  { key: "job", label: "招聘" },
];
const PERIODS = [
  { key: "day", label: "今日" },
  { key: "week", label: "本周" },
  { key: "month", label: "本月" },
];
// 列表排序方式（与 plugin/api.py 的 SORT_MODES 对应）
const SORTS = [
  { key: "default", label: "官方顺序" },
  { key: "score", label: "分数" },
  { key: "comments", label: "评论数" },
  { key: "time", label: "最新发布" },
  { key: "time_asc", label: "最早发布" },
];
// 搜索排序方式（与 ui_search 的 sort 对应）
const SEARCH_SORTS = [
  { key: "relevance", label: "相关度" },
  { key: "date", label: "时间" },
  { key: "score", label: "分数" },
  { key: "comments", label: "评论数" },
];
// 复刻 App.vue 的 gateway 地址解析（侧边栏组件无 props 注入，需自行解析）
function parseGatewayAddress(address) {
  address = (address || "").trim();
  if (!address) return null;
  if (address.includes("://")) {
    try {
      const url = new URL(address);
      return {
        protocol: url.protocol.replace(":", ""),
        host: url.hostname,
        port:
          url.port ||
          (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80"),
        path: url.pathname,
      };
    } catch {
      return null;
    }
  }
  if (address.includes(":")) {
    const parts = address.split(":");
    if (parts.length === 2) {
      return { protocol: null, host: parts[0], port: parts[1], path: "" };
    }
  }
  return { protocol: null, host: address, port: "8000", path: "" };
}
function getHttpProtocol() {
  return window.location.protocol === "https:" ? "https" : "http";
}
function gatewayBase() {
  const parsed = parseGatewayAddress(
    localStorage.getItem("jarvis_gateway_url") || "",
  );
  const host = (parsed && parsed.host) || "127.0.0.1";
  const port = (parsed && parsed.port) || "8000";
  const protocol =
    parsed && parsed.protocol === "https" ? "https" : getHttpProtocol();
  return `${protocol}://${host}:${port}`;
}
// 通过 gateway 插件功能代理端点调用插件私有功能
async function callFunction(functionName, args, nodeId) {
  const authedFetch =
    (typeof window !== "undefined" && window.__jarvisFetch) || fetch;
  const targetNodeId = String(nodeId || "master").trim() || "master";
  const resp = await authedFetch(
    `${gatewayBase()}/api/plugins/${encodeURIComponent(targetNodeId)}/function-call`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        plugin: PLUGIN,
        function: functionName,
        arguments: args || {},
      }),
    },
  );
  let result;
  try {
    result = await resp.json();
  } catch (e) {
    throw new Error("网关响应异常", { cause: e });
  }
  if (!result.success) {
    const err = result.error || {};
    throw new Error(err.message || err.code || "调用失败");
  }
  const payload = result.result || {};
  if (payload.success === false) {
    throw new Error(payload.error || "操作失败");
  }
  return payload;
}
// 生成「当前列表」总结提示词：把用户当前看到的列表（含筛选/排序/分类上下文）交给 Agent
function buildListSummaryPrompt(ctx) {
  const items = (ctx && ctx.items) || [];
  const sortLabel = (ctx && ctx.sortLabel) || "";
  const lines = [];
  const scope = ctx && ctx.isSearch
    ? `搜索「${ctx.query}」的结果`
    : `「${ctx.tabLabel || ""}」分类`;
  lines.push(
    `请总结以下 Hacker News 列表：${scope}，排序方式「${sortLabel}」，共 ${items.length} 条（列表总数 ${ctx.total ?? items.length}）。`,
  );
  lines.push("");
  lines.push("## 要求");
  lines.push("1. 先用 2-3 句话给出整体概览（这批内容主要在讨论什么）。");
  lines.push("2. 按主题归类（如 AI/编程语言/安全/硬件/创业/科学等），每个主题 2-4 条要点，说明「发生了什么 + 为什么值得关注」。");
  lines.push("3. 挑出 3-5 条最值得关注的条目，说明理由（结合分数/评论数判断热度），并给出 HN 链接。");
  lines.push("4. 若列表呈现明显倾向（如集中在某技术/某公司/某争议），指出并解释。");
  lines.push("5. 最后给出一句话观察（这批内容反映的趋势或信号）。");
  lines.push("6. 只基于给定列表，不要编造；需要细节时可调用 hackernews 工具（action=item 传 id 看详情与评论，action=fetch 传 url 抓原文）。");
  lines.push("");
  lines.push("## 列表内容");
  items.forEach((it, i) => {
    lines.push(
      `${i + 1}. ${it.title}（${it.score ?? "-"}分 / ${it.comments ?? "-"}评论 / by ${it.by || "-"} / ${it.time || "-"}）\n   ${it.url}\n   HN: ${it.hn_url} (id=${it.id})`,
    );
  });
  return lines.join("\n");
}
// 生成「总结」提示词：把文章列表交给 Agent 提炼关键信息
function buildDigestPrompt(periodLabel, data) {
  const items = (data && data.items) || [];
  const lines = [];
  lines.push(
    `请阅读以下 Hacker News ${periodLabel}高分文章列表（时间范围 ${data.since} ~ ${data.until}，共 ${items.length} 条），提炼关键信息。`,
  );
  lines.push("");
  lines.push("## 要求");
  lines.push("1. 按主题归类（如 AI/编程语言/安全/硬件/创业/科学等），不要逐条罗列。");
  lines.push("2. 每个主题给出 2-4 条要点，说明「发生了什么 + 为什么值得关注」。");
  lines.push("3. 挑出 3-5 条最值得关注的条目，简述其讨论焦点（结合评论数/分数判断热度）。");
  lines.push("4. 最后给出一句话总体观察（本期技术圈的主要趋势）。");
  lines.push("5. 只基于给定数据，不要编造；必要时可调用 hackernews 工具（action=item/fetch）查看某篇详情。");
  lines.push("");
  lines.push("## 文章列表");
  items.forEach((it, i) => {
    lines.push(
      `${i + 1}. ${it.title}（${it.score}分 / ${it.comments}评论 / by ${it.by} / ${it.time}）\n   ${it.url}\n   HN: ${it.hn_url} (id=${it.id})`,
    );
  });
  return lines.join("\n");
}
// 生成单篇文章「AI 总结」提示词：让 Agent 读原文 + HN 讨论并结构化输出
function buildItemSummaryPrompt(it) {
  const title = (it && it.title) || "(无标题)";
  const lines = [];
  lines.push(`请阅读并总结这篇 Hacker News 文章：「${title}」`);
  lines.push("");
  lines.push("## 文章信息");
  lines.push(`- 标题：${title}`);
  if (it && it.url) lines.push(`- 原文链接：${it.url}`);
  if (it && it.hn_url) lines.push(`- HN 讨论：${it.hn_url} (id=${it.id})`);
  if (it && (it.score != null || it.comments != null)) {
    lines.push(`- 热度：${it.score ?? "-"} 分 / ${it.comments ?? "-"} 评论`);
  }
  if (it && (it.by || it.time)) lines.push(`- 作者/时间：${it.by || "-"} / ${it.time || "-"}`);
  if (it && it.text) {
    lines.push("");
    lines.push("## 正文（HN 文本）");
    lines.push(String(it.text).slice(0, 4000));
  }
  lines.push("");
  lines.push("## 要求");
  lines.push("1. 先给出 2-3 句话的核心结论（这篇讲什么、结论是什么）。");
  lines.push("2. 提炼 3-6 条关键要点，每条一句话，突出事实与数据。");
  lines.push("3. 总结 HN 评论区的主要观点与分歧（正反双方各列要点）。");
  lines.push("4. 说明对开发者/技术选型的启示（如有）。");
  lines.push("5. 只基于原文与讨论，不要编造；信息不足时明确说明。");
  lines.push("");
  lines.push(
    `可用工具：hackernews（action=item 传 item_id=${it && it.id} 获取详情与评论树；action=fetch 传 url 抓取原文正文）。`,
  );
  return lines.join("\n");
}

export default {
  name: "HackerNewsSidebarView",
  props: {
    workingDir: { type: String, default: "" },
  },
  data() {
    return {
      tabs: TABS,
      periods: PERIODS,
      sorts: SORTS,
      searchSorts: SEARCH_SORTS,
      tab: "top",
      // 列表排序（官方顺序 / 分数 / 评论数 / 最新 / 最早）
      sort: "default",
      // 搜索排序（相关度 / 时间 / 分数 / 评论数）
      searchSort: "relevance",
      nodes: [],
      nodeId: "master",
      loading: false,
      error: "",
      message: "",
      items: [],
      offset: 0,
      limit: 20,
      total: 0,
      hasMore: false,
      // 搜索
      searchQuery: "",
      searching: false,
      // 详情
      selected: null,
      detailLoading: false,
      comments: [],
      // 总结
      digestBusy: false,
      // 当前列表总结进行中
      listSummaryBusy: false,
      // 单条 AI 总结进行中的条目（按 item id 记录，避免重复点击）
      itemBusy: {},
    };
  },
  computed: {
    isSearchMode() {
      return !!(this.searchQuery || "").trim();
    },
    title() {
      return this.isSearchMode
        ? `搜索结果`
        : (this.tabs.find((t) => t.key === this.tab) || {}).label || "";
    },
    // 当前排序方式的显示名
    sortLabel() {
      const list = this.isSearchMode ? this.searchSorts : this.sorts;
      const key = this.isSearchMode ? this.searchSort : this.sort;
      return (list.find((s) => s.key === key) || {}).label || key || "";
    },
  },
  mounted() {
    this.loadNodes();
    this.refresh();
  },
  methods: {
    loadNodes() {
      try {
        const getNodes =
          typeof window !== "undefined" && window.__jarvisGetNodes;
        if (typeof getNodes === "function") {
          const list = getNodes() || [];
          this.nodes = list;
          if (list.length && !list.find((n) => n.node_id === this.nodeId)) {
            this.nodeId = list[0].node_id;
          }
        }
      } catch (e) {
        /* ignore */
      }
    },
    nodeLabel(n) {
      return n.name ? `${n.name} (${n.node_id})` : n.node_id;
    },
    onNodeChange() {
      this.selected = null;
      this.refresh();
    },
    switchTab(key) {
      if (this.tab === key && !this.isSearchMode) return;
      this.tab = key;
      this.searchQuery = "";
      this.refresh();
    },
    // 切换列表排序：重新拉取第一页
    onSortChange() {
      this.refresh();
    },
    // 切换搜索排序：重新搜索
    onSearchSortChange() {
      if (!this.isSearchMode) return;
      this.refresh();
    },
    async refresh() {
      this.offset = 0;
      this.items = [];
      this.total = 0;
      this.hasMore = false;
      this.selected = null;
      await this.loadPage(true);
    },
    async loadMore() {
      if (this.loading || !this.hasMore) return;
      await this.loadPage(false);
    },
    async loadPage(reset) {
      if (this.loading) return;
      this.loading = true;
      this.error = "";
      try {
        if (this.isSearchMode) {
          const res = await callFunction(
            "ui_search",
            {
              query: this.searchQuery.trim(),
              limit: this.limit,
              sort: this.searchSort,
            },
            this.nodeId,
          );
          const data = res.data || {};
          this.items = data.items || [];
          this.total = data.nb_hits || this.items.length;
          this.hasMore = false;
        } else {
          const offset = reset ? 0 : this.offset;
          const res = await callFunction(
            "ui_list",
            {
              story_type: this.tab,
              limit: this.limit,
              offset,
              sort: this.sort,
            },
            this.nodeId,
          );
          const data = res.data || {};
          const got = data.items || [];
          this.items = reset ? got : this.items.concat(got);
          this.offset = offset + got.length;
          this.total = data.total || this.items.length;
          this.hasMore = this.offset < this.total && got.length > 0;
        }
      } catch (e) {
        this.error = String((e && e.message) || e);
      } finally {
        this.loading = false;
      }
    },
    doSearch() {
      if (!this.searchQuery.trim()) {
        this.refresh();
        return;
      }
      this.refresh();
    },
    clearSearch() {
      this.searchQuery = "";
      this.refresh();
    },
    async openItem(it) {
      if (!it) return;
      this.selected = it;
      this.detailLoading = true;
      this.comments = [];
      try {
        const res = await callFunction(
          "ui_item",
          { item_id: it.id, with_comments: true, max_comments: 40, depth: 3 },
          this.nodeId,
        );
        const d = res.data || {};
        this.selected = { ...it, ...d };
        this.comments = d.comment_list || [];
      } catch (e) {
        this.error = "加载详情失败: " + String((e && e.message) || e);
      } finally {
        this.detailLoading = false;
      }
    },
    closeDetail() {
      this.selected = null;
      this.comments = [];
    },
    openUrl(url) {
      if (!url) return;
      try {
        window.open(url, "_blank", "noopener");
      } catch (e) {
        /* ignore */
      }
    },
    // 公共：把提示词交给宿主创建 Agent（优先弹窗让用户确认，其次直接创建）
    // 返回 { ok: boolean, cancelled?: boolean, error?: string }
    async createSummaryAgent(prompt, agentName) {
      const openModal =
        typeof window !== "undefined" && window.__jarvisOpenCreateAgentModal;
      const create =
        typeof window !== "undefined" && window.__jarvisCreateAgentForTask;
      if (typeof openModal !== "function" && typeof create !== "function") {
        return { ok: false, error: "宿主未提供创建 Agent 通道，请更新 Jarvis 前端" };
      }
      const workingDir = (this.workingDir || "").trim() || ".";
      const prefill = {
        workingDir,
        task: prompt,
        name: agentName,
        nodeId: this.nodeId,
      };
      if (typeof openModal === "function") {
        const r = await openModal(prefill);
        if (r && r.confirmed) return { ok: true };
        return { ok: false, cancelled: true };
      }
      const r = await create(prefill);
      if (r && r.success) return { ok: true };
      return { ok: false, error: (r && r.error) || "创建失败" };
    },
    // 创建 Agent 提炼关键信息（日/周/月）
    async digest(period) {
      if (this.digestBusy) return;
      const periodLabel = (this.periods.find((p) => p.key === period) || {})
        .label;
      this.digestBusy = true;
      this.error = "";
      this.message = `正在获取${periodLabel}数据…`;
      try {
        const res = await callFunction(
          "digest",
          { period, limit: 30 },
          this.nodeId,
        );
        const data = res.data || {};
        if (!data.items || !data.items.length) {
          this.error = "该时间窗口内没有数据";
          return;
        }
        const prompt = buildDigestPrompt(periodLabel, data);
        this.message = "请在弹出的创建 Agent 窗口中确认…";
        const r = await this.createSummaryAgent(prompt, `HN ${periodLabel}总结`);
        if (r.ok) {
          this.message = `已创建 Agent 提炼${periodLabel}关键信息`;
        } else if (r.cancelled) {
          this.message = "已取消";
        } else {
          this.message = "失败: " + r.error;
          this.error = this.message;
        }
      } catch (e) {
        this.error = "总结失败: " + String((e && e.message) || e);
      } finally {
        this.digestBusy = false;
      }
    },
    // 总结「当前列表」：把用户当前看到的条目（已按分类/排序/搜索筛选）交给 Agent
    async summarizeCurrentList() {
      const items = this.items || [];
      if (!items.length) {
        this.error = "当前列表为空，无法总结";
        return;
      }
      if (this.listSummaryBusy) return;
      this.listSummaryBusy = true;
      this.error = "";
      this.message = "";
      try {
        const prompt = buildListSummaryPrompt({
          items,
          isSearch: this.isSearchMode,
          query: this.searchQuery.trim(),
          tabLabel: this.title,
          sortLabel: this.sortLabel,
          total: this.total,
        });
        const scopeName = this.isSearchMode
          ? `搜索-${this.searchQuery.trim()}`.slice(0, 20)
          : this.title;
        const r = await this.createSummaryAgent(
          prompt,
          `HN 列表总结-${scopeName}`.slice(0, 60),
        );
        if (r.ok) {
          this.message = `已创建 Agent 总结当前列表（${items.length} 条）`;
        } else if (r.cancelled) {
          this.message = "已取消";
        } else {
          this.error = "列表总结失败: " + r.error;
        }
      } catch (e) {
        this.error = "列表总结失败: " + String((e && e.message) || e);
      } finally {
        this.listSummaryBusy = false;
      }
    },
    async summarizeItem(it) {
      if (!it || !it.id) return;
      const key = String(it.id);
      if (this.itemBusy[key]) return;
      this.itemBusy = { ...this.itemBusy, [key]: true };
      this.error = "";
      this.message = "";
      try {
        const prompt = buildItemSummaryPrompt(it);
        const shortTitle = String(it.title || "").slice(0, 24);
        const r = await this.createSummaryAgent(prompt, `HN 总结-${shortTitle}`);
        if (r.ok) {
          this.message = `已创建 Agent 总结「${shortTitle}」`;
        } else if (r.cancelled) {
          this.message = "已取消";
        } else {
          this.error = "AI 总结失败: " + r.error;
        }
      } catch (e) {
        this.error = "AI 总结失败: " + String((e && e.message) || e);
      } finally {
        this.itemBusy = { ...this.itemBusy, [key]: false };
      }
    },
    fmtScore(s) {
      return s == null ? "-" : String(s);
    },
  },
  template: `
  <div style="padding:12px;font-size:13px;color:#ddd;overflow:auto;height:100%;box-sizing:border-box;">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
      <strong style="font-size:14px;">Hacker News</strong>
      <button @click="refresh" :disabled="loading"
        style="padding:2px 8px;background:#333;color:#ddd;border:none;border-radius:4px;cursor:pointer;font-size:11px;">
        {{ loading ? '加载中…' : '刷新' }}
      </button>
    </div>

    <!-- 节点 -->
    <div v-if="nodes.length > 1" style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
      <span style="font-size:11px;color:#888;">节点</span>
      <select v-model="nodeId" @change="onNodeChange"
        style="flex:1;min-width:0;padding:4px 6px;background:#1e1e1e;color:#ddd;border:1px solid #444;border-radius:4px;font-size:12px;">
        <option v-for="n in nodes" :key="n.node_id" :value="n.node_id">{{ nodeLabel(n) }}</option>
      </select>
    </div>

    <!-- 搜索 -->
    <div style="display:flex;gap:6px;margin-bottom:8px;">
      <input v-model="searchQuery" @keyup.enter="doSearch" placeholder="搜索 HN 文章…"
        style="flex:1;min-width:0;padding:5px 8px;background:#1e1e1e;color:#ddd;border:1px solid #444;border-radius:4px;font-size:12px;" />
      <button @click="doSearch" :disabled="loading"
        style="padding:5px 10px;background:#0b5fff;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;">搜索</button>
      <button v-if="isSearchMode" @click="clearSearch"
        style="padding:5px 8px;background:#333;color:#ddd;border:none;border-radius:4px;cursor:pointer;font-size:12px;">×</button>
    </div>

    <!-- 分类标签 + 排序 -->
    <div v-if="!isSearchMode" style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px;align-items:center;">
      <button v-for="t in tabs" :key="t.key" @click="switchTab(t.key)"
        :style="{padding:'3px 8px',border:'none',borderRadius:'4px',cursor:'pointer',fontSize:'11px',
                 background: tab===t.key ? '#0b5fff' : '#333', color: tab===t.key ? '#fff' : '#ddd'}">
        {{ t.label }}
      </button>
      <select v-model="sort" @change="onSortChange" :disabled="loading" title="排序方式"
        style="margin-left:auto;padding:3px 6px;background:#1e1e1e;color:#ddd;border:1px solid #444;border-radius:4px;font-size:11px;">
        <option v-for="s in sorts" :key="s.key" :value="s.key">排序：{{ s.label }}</option>
      </select>
    </div>

    <!-- 搜索模式下的排序 -->
    <div v-if="isSearchMode" style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
      <span style="font-size:11px;color:#888;">排序</span>
      <select v-model="searchSort" @change="onSearchSortChange" :disabled="loading"
        style="flex:1;min-width:0;padding:3px 6px;background:#1e1e1e;color:#ddd;border:1px solid #444;border-radius:4px;font-size:11px;">
        <option v-for="s in searchSorts" :key="s.key" :value="s.key">{{ s.label }}</option>
      </select>
    </div>

    <!-- 总结按钮 -->
    <div style="display:flex;align-items:center;gap:6px;margin-bottom:10px;padding:8px;background:#252526;border-radius:6px;">
      <span style="font-size:11px;color:#888;">AI 总结：</span>
      <button v-for="p in periods" :key="p.key" @click="digest(p.key)" :disabled="digestBusy"
        style="padding:3px 8px;background:#2d6a4f;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;">
        {{ p.label }}
      </button>
      <span v-if="digestBusy" style="font-size:11px;color:#888;">处理中…</span>
    </div>

    <!-- 提示 -->
    <div v-if="error" style="font-size:11px;color:#f87171;margin-bottom:8px;">{{ error }}</div>
    <div v-if="message" style="font-size:11px;color:#58a6ff;margin-bottom:8px;">{{ message }}</div>

    <!-- 列表标题 + 当前列表总结 -->
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
      <div style="font-size:11px;color:#888;">
        {{ title }} <span v-if="total">· 共 {{ total }} 条</span>
        <span v-if="items.length"> · 已加载 {{ items.length }} 条 · 排序：{{ sortLabel }}</span>
      </div>
      <button v-if="items.length" @click="summarizeCurrentList" :disabled="listSummaryBusy"
        title="把当前列表（含分类/排序/搜索筛选结果）交给 Agent 总结"
        style="flex-shrink:0;padding:2px 8px;background:#2d6a4f;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;">
        {{ listSummaryBusy ? '处理中…' : 'AI 总结当前列表' }}
      </button>
    </div>
    <div v-if="!items.length && !loading" style="color:#888;font-size:12px;padding:12px 0;">暂无数据</div>
    <div v-for="(it, i) in items" :key="it.id" @click="openItem(it)"
      style="padding:7px 8px;margin-bottom:6px;background:#252526;border-radius:6px;cursor:pointer;"
      onmouseover="this.style.background='#2d2d30'" onmouseout="this.style.background='#252526'">
      <div style="color:#e6e6e6;line-height:1.35;">{{ i + 1 + (isSearchMode?0:offset-limit) }}. {{ it.title }}</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;">
        <div style="font-size:11px;color:#888;">
          {{ fmtScore(it.score) }}分 · {{ it.comments }}评论 · {{ it.by }} · {{ it.time }}
        </div>
        <button @click.stop="summarizeItem(it)" :disabled="!!itemBusy[String(it.id)]"
          title="让 AI 阅读原文与 HN 讨论并输出结构化总结"
          style="flex-shrink:0;padding:2px 7px;background:#2d6a4f;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:11px;">
          {{ itemBusy[String(it.id)] ? '处理中…' : 'AI 总结' }}
        </button>
      </div>
    </div>
    <div v-if="hasMore" style="text-align:center;margin:8px 0;">
      <button @click="loadMore" :disabled="loading"
        style="padding:4px 12px;background:#333;color:#ddd;border:none;border-radius:4px;cursor:pointer;font-size:12px;">
        {{ loading ? '加载中…' : '加载更多' }}
      </button>
    </div>

    <!-- 详情弹层 -->
    <div v-if="selected" style="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9999;display:flex;align-items:center;justify-content:center;"
      @click.self="closeDetail">
      <div style="width:min(720px,92vw);max-height:86vh;overflow:auto;background:#1e1e1e;border:1px solid #444;border-radius:8px;padding:16px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <strong style="font-size:15px;color:#fff;line-height:1.4;">{{ selected.title }}</strong>
          <button @click="closeDetail" style="background:none;border:none;color:#aaa;font-size:18px;cursor:pointer;">×</button>
        </div>
        <div style="font-size:12px;color:#888;margin:6px 0 10px;">
          {{ fmtScore(selected.score) }}分 · {{ selected.comments }}评论 · {{ selected.by }} · {{ selected.time }}
        </div>
        <div style="display:flex;gap:8px;margin-bottom:10px;">
          <button @click="openUrl(selected.url)"
            style="padding:4px 10px;background:#0b5fff;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:12px;">打开原文</button>
          <button @click="openUrl(selected.hn_url)"
            style="padding:4px 10px;background:#333;color:#ddd;border:none;border-radius:4px;cursor:pointer;font-size:12px;">HN 讨论</button>
        </div>
        <div v-if="selected.text" style="font-size:12px;color:#ccc;white-space:pre-wrap;background:#252526;padding:8px;border-radius:6px;margin-bottom:10px;">{{ selected.text }}</div>
        <div style="font-size:12px;color:#888;margin-bottom:6px;">评论（{{ comments.length }}）</div>
        <div v-if="detailLoading" style="color:#888;font-size:12px;">加载评论中…</div>
        <div v-for="c in comments" :key="c.id"
          :style="{marginLeft: (c.depth*16)+'px', padding:'6px 8px', marginBottom:'6px', background:'#252526', borderRadius:'6px', borderLeft:'2px solid #3a3a3a'}">
          <div style="font-size:11px;color:#58a6ff;">{{ c.by }} · {{ c.time }}</div>
          <div style="font-size:12px;color:#ccc;white-space:pre-wrap;margin-top:2px;">{{ c.text }}</div>
        </div>
      </div>
    </div>
  </div>
  `,
};
