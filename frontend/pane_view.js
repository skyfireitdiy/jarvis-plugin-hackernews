// hackernews 插件前端 pane 视图（pane_views 扩展点，view = 'plugin-pane:article'）。
// 约定：纯浏览器 ES module，用 window.Vue 渲染，导出 default 组件，不 import 'vue'。
//
// 职责：在工作区 pane 内展示「HN 条目」的完整内容——工具条（打开原文 / HN 讨论 /
// 重新抓取 / 复制文字 / 复制链接 / 导出图片 / 导出 PDF / AI 分析 / 关闭）、
// 原文正文（Markdown 渲染）、HN 评论树。
// 全部内容都在 pane 内，不使用任何浮动弹窗/遮罩层。
//
// 宿主 pane 组件不接收任何 props（App.vue 的 <component :is> 无参数），
// 因此内容通过全局通道传递：
//   window.__hackernewsArticle = { title, url, hnUrl, nodeId, content, loading, error,
//                                  comments, commentsLoading, commentsError, commentsCount,
//                                  tab, updatedAt }
// 由本模块挂载的 window.__hackernewsShowArticle(...) 等写入并广播 'hackernews-article' 事件，
// pane 组件订阅该事件刷新自身状态。
//
// 对外钩子（供 sidebar_view.js 调用）：
//   window.__hackernewsShowArticle({ title, url, hnUrl, nodeId, content, comments, tab })
//   window.__hackernewsSetArticleLoading({ title, url, hnUrl, nodeId })
//   window.__hackernewsSetArticleError({ title, url, hnUrl, nodeId, error, tab })
//   window.__hackernewsSetComments({ comments, commentsCount, commentsError, tab })
//   window.__hackernewsRefreshArticle()   重新抓取当前正文（返回 Promise）
//   window.__hackernewsCloseArticlePane() 关闭承载本 pane 的工作区区域
//
// 渲染：Markdown → HTML 复用宿主 window.__jarvisRenderMarkdown（marked + highlight.js +
// mermaid/dot 占位），DOM 挂载后调 window.__jarvisRenderDiagrams 出图。
// 宿主未提供上述钩子时降级为纯文本展示（不报错）。
const PLUGIN = "hackernews";
const PANE_VIEW = "plugin-pane:article";
const EVENT_NAME = "hackernews-article";
const STATE_KEY = "__hackernewsArticle";
// 评论分页步长（一次渲染多少条，点「显示更多评论」再追加）
const COMMENT_PAGE = 60;

// ===== 翻译模块接入（纯前端）=====
// 翻译逻辑在 frontend/translate.js（挂 window.__hackernewsTranslate）。
// 宿主用 Blob URL + import() 加载插件 JS，Blob module 不能解析相对路径 import，
// 所以这里不 import，而是「确保 window 上有单例」：没有就 fetch 同源静态文件
// （/api/plugins/{node}/hackernews/frontend/translate.js）并 import() 安装。
let translateLoading = null;
function ensureTranslate() {
  if (typeof window !== "undefined" && window.__hackernewsTranslate) {
    return Promise.resolve(window.__hackernewsTranslate);
  }
  if (translateLoading) return translateLoading;
  translateLoading = (async () => {
    try {
      const authedFetch =
        (typeof window !== "undefined" && window.__jarvisFetch) || fetch;
      const url = `${gatewayBase()}/api/plugins/${encodeURIComponent(
        "master",
      )}/hackernews/frontend/translate.js`;
      const resp = await authedFetch(url);
      if (!resp || !resp.ok) return null;
      const result = await resp.json();
      const source =
        (result && result.data && result.data.content) ||
        (result && result.content) ||
        "";
      if (!source) return null;
      const blob = new Blob([source], { type: "application/javascript" });
      const blobUrl = URL.createObjectURL(blob);
      try {
        const mod = await import(/* @vite-ignore */ blobUrl);
        if (mod && mod.default) {
          window.__hackernewsTranslate = mod.default;
          return mod.default;
        }
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      return (typeof window !== "undefined" && window.__hackernewsTranslate) || null;
    } catch (e) {
      console.warn("[hackernews] 加载翻译模块失败:", e);
      return null;
    } finally {
      translateLoading = null;
    }
  })();
  return translateLoading;
}

// ===== 网关访问（与 sidebar_view.js 保持一致，插件前端不共享模块）=====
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
      };
    } catch {
      return null;
    }
  }
  if (address.includes(":")) {
    const parts = address.split(":");
    if (parts.length === 2) return { protocol: null, host: parts[0], port: parts[1] };
  }
  return { protocol: null, host: address, port: "8000" };
}
function gatewayBase() {
  const parsed = parseGatewayAddress(
    localStorage.getItem("jarvis_gateway_url") || "",
  );
  const host = (parsed && parsed.host) || "127.0.0.1";
  const port = (parsed && parsed.port) || "8000";
  const protocol =
    parsed && parsed.protocol === "https"
      ? "https"
      : window.location.protocol === "https:"
        ? "https"
        : "http";
  return `${protocol}://${host}:${port}`;
}
// 调用插件私有功能（gateway 插件功能代理端点）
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
  if (payload.success === false) throw new Error(payload.error || "操作失败");
  return payload;
}

// ===== 全局状态与广播 =====
function emptyState() {
  return {
    title: "",
    url: "",
    hnUrl: "",
    nodeId: "master",
    content: "",
    loading: false,
    error: "",
    comments: [],
    commentsLoading: false,
    commentsError: "",
    // HN 上的评论总数（详情接口 item.comments），用于 tab 上显示「已加载/总数」
    commentsCount: 0,
    // 条目元信息（分数 / 作者 / 发布时间 / HN 条目 id）：AI 分析提示词与导出使用
    score: null,
    by: "",
    time: "",
    itemId: null,
    // 期望显示的 tab（'article' / 'comments'）：由 showArticle 写入，
    // pane 组件订阅事件后同步自身 tab，保证「点条目 → 直接看到正文或评论」。
    tab: "article",
    updatedAt: 0,
  };
}
// 从载荷里提取条目元信息（分数 / 作者 / 时间 / id），未提供的字段保留原值。
function metaPatch(payload) {
  const p = payload || {};
  const patch = {};
  if (p.score != null) patch.score = Number(p.score) || 0;
  if (p.by != null) patch.by = String(p.by || "");
  if (p.time != null) patch.time = String(p.time || "");
  if (p.itemId != null) patch.itemId = p.itemId;
  return patch;
}
// 判断本次写入是否属于「新条目」：url / hnUrl 与当前状态不同即为新条目。
// 用于让新条目一律从正文 tab 开始，避免继承上一个条目停在评论 tab 的状态。
function isNewArticle(payload) {
  if (!payload) return false;
  const prev = readState();
  // 优先用 HN 条目链接（每条唯一）；纯文本帖没有外链时 url 会回落到 hnUrl
  const hnUrl = String(payload.hnUrl || "");
  if (hnUrl) return hnUrl !== prev.hnUrl;
  const url = String(payload.url || "");
  return !!url && url !== prev.url;
}
function readState() {
  const s = (typeof window !== "undefined" && window[STATE_KEY]) || null;
  return s && typeof s === "object" ? { ...emptyState(), ...s } : emptyState();
}
function writeState(patch) {
  const next = { ...readState(), ...(patch || {}) };
  if (typeof window !== "undefined") {
    window[STATE_KEY] = next;
    try {
      window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: next }));
    } catch (e) {
      /* ignore */
    }
  }
  return next;
}
// 确保承载本插件的 pane 已打开（不写状态）。
// 用于「评论先到、正文后到」的场景：评论到达时只更新状态，不打开 pane；
// 等正文（或正文失败）到达时再打开，避免用户先看到空 pane。
function ensureArticlePaneOpen() {
  if (typeof window === "undefined") return { success: false, error: "无 window" };
  const open = window.__jarvisOpenPane;
  if (typeof open === "function") {
    try {
      const r = open(PANE_VIEW, { replaceActive: false });
      if (r && r.success === false) {
        console.warn("[hackernews] 打开插件 pane 失败:", r.error);
      } else {
        return { success: true };
      }
    } catch (e) {
      console.warn("[hackernews] __jarvisOpenPane 打开 pane 异常:", e);
    }
  }
  return { success: false, error: "宿主未提供 pane 打开接口" };
}
// 打开工作区 pane：复用已有 plugin-pane:article pane → 空 pane 原地 → 分割出新 pane。
// 注意：必须用 replaceActive:false（走宿主 openPluginPane → ensurePaneForView），
// 这样不会覆盖用户当前正在看的 pane；replaceActive:true 会「替换当前激活 pane」。
function openArticlePane() {
  if (typeof window === "undefined") return { success: false, error: "无 window" };
  // 优先用 __jarvisOpenPane：它专为插件 pane 设计（复用已有 plugin-pane:<id> pane →
  // 空 pane 原地 → 分割新 pane），不会把 pane 的 view 改成宿主 'preview'。
  // 注意：不要用 __jarvisOpenMarkdownPane({ pluginPaneView })——该钩子要求 content 非空，
  // 且宿主未提供插件 pane 渲染时会退化成宿主 Markdown 预览 pane（只有正文、没有工具条/评论）。
  const open = window.__jarvisOpenPane;
  if (typeof open === "function") {
    try {
      const r = open(PANE_VIEW, { replaceActive: false });
      if (r && r.success === false) {
        console.warn("[hackernews] 打开插件 pane 失败:", r.error);
      } else {
        return { success: true };
      }
    } catch (e) {
      console.warn("[hackernews] __jarvisOpenPane 打开 pane 异常:", e);
    }
  }
  // 兜底：宿主较老、未提供 __jarvisOpenPane 时，退回 __jarvisOpenMarkdownPane。
  // 注意：必须带 pluginPaneView（否则宿主会退化成只渲染正文的 preview pane，
  // 用户看到的就是「只有正文、没有工具条/评论」）；且 content 不能为空，
  // 否则宿主直接返回失败（什么都不发生）。
  const openMd = window.__jarvisOpenMarkdownPane;
  if (typeof openMd === "function") {
    try {
      const st = readState();
      const r = openMd({
        pluginPaneView: PANE_VIEW,
        title: st.title || "原文正文",
        content: String(st.content || "").trim() || "（正文抓取中…）",
        nodeId: st.nodeId,
      });
      if (!r || r.success !== false) return { success: true };
    } catch (e) {
      console.warn("[hackernews] __jarvisOpenMarkdownPane 打开 pane 失败:", e);
    }
  }
  return { success: false, error: "宿主未提供 pane 打开接口" };
}
// 把文章标题上报给宿主 pane 头部（插件 pane 组件不接收 props，标题只能走全局钩子）。
// 宿主未提供钩子时静默忽略（标题仍显示在 pane 内工具条上）。
function syncPaneTitle(title) {
  const set =
    typeof window !== "undefined" && window.__jarvisSetPluginPaneTitle;
  if (typeof set !== "function") return;
  try {
    set(PANE_VIEW, String(title || "").trim());
  } catch (e) {
    /* ignore */
  }
}
// 解码 HTML 实体（HN 评论正文里常见 &#x27; &gt; &quot; 等）
function decodeEntities(text) {
  const str = String(text || "");
  if (!str.includes("&")) return str;
  try {
    const ta = document.createElement("textarea");
    ta.innerHTML = str;
    return ta.value;
  } catch (e) {
    return str;
  }
}
function showToast(message, type) {
  try {
    if (typeof window.__jarvisShowToast === "function") {
      window.__jarvisShowToast(message, type || "success");
    }
  } catch (e) {
    /* ignore */
  }
}

// ===== AI 分析：提示词构建 =====
// 正文裁剪上限：太长会挤占上下文，超出部分截断并注明。
const AI_ARTICLE_MAX_CHARS = 12000;
// 评论裁剪上限：按条数与总字数双重限制，优先保留顶层高赞评论（HN 评论树按层级展开）。
const AI_COMMENTS_MAX_ITEMS = 60;
const AI_COMMENTS_MAX_CHARS = 12000;

function truncateText(text, maxChars) {
  const str = String(text || "");
  if (!maxChars || str.length <= maxChars) return { text: str, truncated: false };
  return { text: str.slice(0, maxChars), truncated: true };
}

// 把评论列表拼成带缩进的纯文本（与「复制评论」格式一致），并做条数/字数裁剪。
function formatCommentsForPrompt(list) {
  const items = Array.isArray(list) ? list : [];
  const lines = [];
  let used = 0;
  let count = 0;
  for (const c of items) {
    if (count >= AI_COMMENTS_MAX_ITEMS) break;
    const indent = "  ".repeat(Math.max(0, Number(c.depth) || 0));
    const head = [c.by || "匿名", c.time || ""].filter(Boolean).join(" · ");
    const body = String(c.text || "").trim();
    if (!body) continue;
    const block = `${indent}- ${head}：${body.split("\n").join("\n" + indent + "  ")}`;
    if (used + block.length > AI_COMMENTS_MAX_CHARS) break;
    lines.push(block);
    used += block.length;
    count += 1;
  }
  return {
    text: lines.join("\n"),
    used: count,
    total: items.length,
    truncated: count < items.length,
  };
}

// 构建「AI 分析」提示词：条目基本信息 + 正文（裁剪）+ 评论（裁剪）。
function buildAnalysisPrompt(state) {
  const st = state || {};
  const title = String(st.title || "(无标题)");
  const lines = [];
  lines.push(`请分析这篇 Hacker News 条目：「${title}」`);
  lines.push("");
  lines.push("## 条目信息");
  lines.push(`- 标题：${title}`);
  if (st.url) lines.push(`- 原文链接：${st.url}`);
  if (st.hnUrl) lines.push(`- HN 讨论：${st.hnUrl}`);
  if (st.score != null || st.commentsCount != null) {
    lines.push(`- 热度：${st.score != null ? st.score : "-"} 分 / ${st.commentsCount != null ? st.commentsCount : "-"} 评论`);
  }
  if (st.by || st.time) lines.push(`- 作者/时间：${st.by || "-"} / ${st.time || "-"}`);

  const article = truncateText(st.content, AI_ARTICLE_MAX_CHARS);
  lines.push("");
  lines.push("## 原文正文" + (article.truncated ? `（已截断，仅保留前 ${AI_ARTICLE_MAX_CHARS} 字）` : ""));
  lines.push(article.text.trim() || "（无正文：纯文本帖或原文不可抓取）");

  const cm = formatCommentsForPrompt(st.comments);
  lines.push("");
  lines.push(
    "## HN 评论" +
      (cm.total
        ? `（共 ${cm.total} 条，以下为前 ${cm.used} 条${cm.truncated ? "，已截断" : ""}）`
        : "（暂无评论）"),
  );
  lines.push(cm.text || "（暂无评论）");

  lines.push("");
  lines.push("## 要求");
  lines.push("1. 先用 2-3 句话给出核心结论（这篇讲什么、结论是什么）。");
  lines.push("2. 提炼 3-6 条关键要点，每条一句话，突出事实与数据。");
  lines.push("3. 总结评论区的主要观点与分歧（正反双方各列要点），并指出高价值补充信息。");
  lines.push("4. 说明对开发者/技术选型的启示（如有），以及值得进一步查证的点。");
  lines.push("5. 只基于以上原文与评论，不要编造；信息不足时明确说明。");
  return lines.join("\n");
}

// ===== 导出：图片 / PDF =====
// 导出用的 DOM 快照：把正文 HTML 与评论列表拼成自包含容器（不依赖当前 tab 是否可见），
// 容器挂到 body 下并移出视口（保持可渲染尺寸，html-to-image 才能取到内容）。
function buildExportElement(state) {
  const st = state || {};
  const wrap = document.createElement("div");
  wrap.className = "hn-export-root";
  wrap.style.position = "fixed";
  wrap.style.left = "-100000px";
  wrap.style.top = "0";
  wrap.style.width = "760px";
  wrap.style.padding = "16px 20px";
  wrap.style.background = "#ffffff";
  wrap.style.color = "#1f2328";
  wrap.style.fontFamily =
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
  wrap.style.fontSize = "13px";
  wrap.style.lineHeight = "1.7";
  wrap.style.zIndex = "-1";

  const titleEl = document.createElement("div");
  titleEl.textContent = String(st.title || "HN 条目");
  titleEl.style.fontSize = "18px";
  titleEl.style.fontWeight = "700";
  titleEl.style.marginBottom = "6px";
  titleEl.style.color = "#111827";
  wrap.appendChild(titleEl);

  const metaEl = document.createElement("div");
  const metaParts = [];
  if (st.url) metaParts.push(st.url);
  if (st.hnUrl) metaParts.push(st.hnUrl);
  metaEl.textContent = metaParts.join("  |  ");
  metaEl.style.fontSize = "11px";
  metaEl.style.color = "#6b7280";
  metaEl.style.marginBottom = "12px";
  metaEl.style.wordBreak = "break-all";
  wrap.appendChild(metaEl);

  const content = String(st.content || "").trim();
  if (content) {
    const body = document.createElement("div");
    body.className = "md-preview-content message-body markdown-content";
    body.style.color = "#1f2328";
    body.style.background = "transparent";
    const render =
      typeof window !== "undefined" && window.__jarvisRenderMarkdown;
    if (typeof render === "function") {
      try {
        body.innerHTML = render(content) || "";
      } catch (e) {
        body.textContent = content;
      }
    } else {
      body.textContent = content;
    }
    wrap.appendChild(body);
  } else {
    const hint = document.createElement("div");
    hint.textContent = "（无正文：纯文本帖或原文不可抓取）";
    hint.style.color = "#6b7280";
    wrap.appendChild(hint);
  }

  const list = Array.isArray(st.comments) ? st.comments : [];
  if (list.length) {
    const head = document.createElement("div");
    head.textContent = `HN 评论（${list.length} 条）`;
    head.style.fontSize = "15px";
    head.style.fontWeight = "700";
    head.style.margin = "20px 0 8px";
    head.style.color = "#111827";
    wrap.appendChild(head);
    for (const c of list) {
      const item = document.createElement("div");
      item.style.marginLeft = `${Math.max(0, Number(c.depth) || 0) * 14}px`;
      item.style.padding = "6px 8px";
      item.style.marginBottom = "6px";
      item.style.background = "#f6f8fa";
      item.style.borderLeft = "2px solid #d0d7de";
      item.style.borderRadius = "4px";
      const meta = document.createElement("div");
      meta.textContent = [c.by || "匿名", c.time || ""].filter(Boolean).join(" · ");
      meta.style.fontSize = "11px";
      meta.style.color = "#57606a";
      const text = document.createElement("div");
      text.textContent = String(c.text || "");
      text.style.fontSize = "12px";
      text.style.whiteSpace = "pre-wrap";
      text.style.wordBreak = "break-word";
      item.appendChild(meta);
      item.appendChild(text);
      wrap.appendChild(item);
    }
  }
  document.body.appendChild(wrap);
  return wrap;
}

// 导出为图片：复用宿主 __jarvisExportElementAsImage（合成带信息条的 PNG，优先复制剪贴板）。
async function exportPaneImage(state) {
  const fn =
    typeof window !== "undefined" && window.__jarvisExportElementAsImage;
  if (typeof fn !== "function") {
    return { ok: false, error: "宿主未提供导出图片能力，请更新 Jarvis 前端" };
  }
  const st = state || {};
  let el = null;
  try {
    el = buildExportElement(st);
    const result = await fn(el, {
      title: String(st.title || "HN 条目"),
      subtitle: String(st.hnUrl || st.url || ""),
      time: new Date().toLocaleString(),
      filename: `hackernews-${Date.now()}`,
    });
    return result || { ok: false, error: "导出失败" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }
}

// 导出为 PDF：复用宿主 __jarvisExportHtmlAsPdf（浏览器打印 → 另存为 PDF）。
async function exportPanePdf(state) {
  const fn = typeof window !== "undefined" && window.__jarvisExportHtmlAsPdf;
  if (typeof fn !== "function") {
    return { ok: false, error: "宿主未提供导出 PDF 能力，请更新 Jarvis 前端" };
  }
  const st = state || {};
  let el = null;
  try {
    el = buildExportElement(st);
    const html = el.innerHTML;
    const result = await fn({
      html,
      title: String(st.title || "HN 条目"),
    });
    return result || { ok: false, error: "导出失败" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }
}

// ===== 对外钩子 =====
function installGlobalHooks() {
  if (typeof window === "undefined") return;
  // 展示正文（抓取完成）
  window.__hackernewsShowArticle = (payload = {}) => {
    writeState({
      title: String(payload.title || ""),
      url: String(payload.url || ""),
      hnUrl: String(payload.hnUrl || ""),
      nodeId: String(payload.nodeId || "master"),
      content: String(payload.content || ""),
      loading: false,
      error: "",
      // 正文到达时不清空已到达的评论（评论可能先返回）
      comments: Array.isArray(payload.comments)
        ? payload.comments
        : readState().comments,
      // 未显式传评论状态时保留原值（评论可能仍在加载中，不能因为正文到达就
      // 把「加载中」置为 false，否则评论 tab 会先显示「暂无评论」再跳变）
      commentsLoading:
        payload.commentsLoading != null
          ? !!payload.commentsLoading
          : readState().commentsLoading,
      commentsError:
        payload.commentsError != null
          ? String(payload.commentsError || "")
          : readState().commentsError,
      commentsCount:
        payload.commentsCount != null
          ? Number(payload.commentsCount) || 0
          : readState().commentsCount,
      ...metaPatch(payload),
      // 未显式指定 tab 时保留当前 tab（用户可能已切到评论）；
      // 但新条目（url/hnUrl 变化）一律回到正文 tab——否则上一个条目停在评论 tab 时，
      // 新条目正文到达后仍会显示评论 tab。
      tab:
        payload.tab === "comments" || payload.tab === "article"
          ? payload.tab
          : isNewArticle(payload)
            ? "article"
            : readState().tab,
      updatedAt: Date.now(),
    });
    syncPaneTitle(payload.title);
    return openArticlePane();
  };
  // 展示「抓取中」
  window.__hackernewsSetArticleLoading = (payload = {}) => {
    // 先写入 loading 状态（标题立即更新），再打开 pane；否则 pane 会先以
    // 「上一个条目的内容」渲染一瞬再跳变。
    writeState({
      title: String(payload.title || ""),
      url: String(payload.url || ""),
      hnUrl: String(payload.hnUrl || ""),
      nodeId: String(payload.nodeId || "master"),
      content: "",
      loading: true,
      error: "",
      comments: [],
      commentsLoading: true,
      commentsError: "",
      commentsCount: 0,
      // 新条目：元信息以本次载荷为准，未提供则清空（避免沿用上一条目的分数/作者）
      score: payload.score != null ? Number(payload.score) || 0 : null,
      by: String(payload.by || ""),
      time: String(payload.time || ""),
      itemId: payload.itemId != null ? payload.itemId : null,
      // 新条目从正文 tab 开始（正文抓取失败时，评论到达后会自动落到评论 tab）
      tab: "article",
      updatedAt: Date.now(),
    });
    syncPaneTitle(payload.title);
    return openArticlePane();
  };
  // 展示抓取失败
  window.__hackernewsSetArticleError = (payload = {}) => {
    writeState({
      title: String(payload.title || ""),
      url: String(payload.url || ""),
      hnUrl: String(payload.hnUrl || ""),
      nodeId: String(payload.nodeId || "master"),
      content: "",
      loading: false,
      error: String(payload.error || "抓取失败"),
      // 正文失败不清空已到达的评论（评论可能先于正文返回）
      comments: Array.isArray(payload.comments)
        ? payload.comments
        : readState().comments,
      commentsLoading:
        payload.commentsLoading != null
          ? !!payload.commentsLoading
          : readState().commentsLoading,
      commentsError:
        payload.commentsError != null
          ? String(payload.commentsError || "")
          : readState().commentsError,
      ...metaPatch(payload),
      // 正文失败但评论已到达时可直接落到评论 tab；未指定则保留当前 tab
      tab:
        payload.tab === "comments" || payload.tab === "article"
          ? payload.tab
          : readState().tab,
      updatedAt: Date.now(),
    });
    syncPaneTitle(payload.title);
    return openArticlePane();
  };
  // 更新 HN 评论（详情/评论异步到达后调用，不重新打开 pane）
  window.__hackernewsSetComments = (payload = {}) => {
    const prev = readState();
    const patch = {
      comments: Array.isArray(payload.comments) ? payload.comments : [],
      // 评论到达（或失败）后不再显示「加载中」
      commentsLoading: false,
      commentsError: String(payload.commentsError || ""),
    };
    if (payload.commentsCount != null) {
      patch.commentsCount = Number(payload.commentsCount) || 0;
    }
    if (payload.tab === "comments" || payload.tab === "article") {
      patch.tab = payload.tab;
    } else if (
      // 正文抓取失败（或没有可展示正文）而评论已到达时，自动落到评论 tab，
      // 避免用户点开条目后只看到一片空白/错误提示。
      // 注意：正文仍在抓取中（loading）时不能切——否则评论先到就会把 tab 抢到评论，
      // 正文随后到达也不会切回正文。
      !prev.loading &&
      patch.comments.length > 0 &&
      (prev.error || !String(prev.content || "").trim()) &&
      prev.tab !== "comments"
    ) {
      patch.tab = "comments";
    }
    writeState(patch);
    // 评论先于正文到达时，pane 可能还没打开（正文到达时才打开）：这里补一次，
    // 保证「评论已到但 pane 没打开」不会让用户觉得点了没反应。
    return ensureArticlePaneOpen();
  };
  // 重新抓取当前正文
  window.__hackernewsRefreshArticle = async () => {
    const cur = readState();
    if (!cur.url) return { success: false, error: "没有可重新抓取的链接" };
    // 纯文本帖（url === hnUrl）没有可抓的网页，提示用户
    if (cur.url === cur.hnUrl) {
      return { success: false, error: "该条目没有外链原文（纯文本帖）" };
    }
    writeState({ loading: true, error: "" });
    try {
      const res = await callFunction("fetch_markdown", { url: cur.url, mode: "text" }, cur.nodeId);
      const md = ((res && res.data) || {}).content || "";
      if (!String(md).trim()) throw new Error("未获取到正文内容");
      // 重新抓取成功后切回正文 tab，让用户直接看到结果
      writeState({
        content: md,
        loading: false,
        error: "",
        tab: "article",
        updatedAt: Date.now(),
      });
      return { success: true };
    } catch (e) {
      const msg = String((e && e.message) || e);
      // 失败时若已有评论，直接落到评论 tab（正文 tab 上仍有错误提示与跳转链接）
      const hasComments = (readState().comments || []).length > 0;
      writeState({ loading: false, error: "抓取原文失败: " + msg });
      if (hasComments) writeState({ tab: "comments" });
      return { success: false, error: msg };
    }
  };
  // 关闭承载本 pane 的工作区区域（宿主未提供时静默失败）
  window.__hackernewsCloseArticlePane = () => {
    const close =
      typeof window !== "undefined" && window.__jarvisClosePane;
    if (typeof close !== "function") return { success: false, error: "宿主未提供关闭 pane 接口" };
    try {
      return close(PANE_VIEW) || { success: true };
    } catch (e) {
      return { success: false, error: String((e && e.message) || e) };
    }
  };
}

// ===== Vue 组件 =====
const paneComponent = {
  name: "HackerNewsArticlePane",
  data() {
    return {
      state: readState(),
      copied: false,
      copyTimer: null,
      // 正文 / 评论两个区块的切换（初值取全局状态里的期望 tab）
      tab: readState().tab === "comments" ? "comments" : "article",
      // 评论分页：一次显示的评论条数（「显示更多评论」每次 +COMMENT_PAGE）
      commentLimit: COMMENT_PAGE,
      // AI 分析：正在打开创建 Agent 弹窗（防重复点击）
      aiBusy: false,
      // ===== 翻译（纯前端）=====
      // 是否显示译文（与 sidebar 共用 localStorage 开关）
      translateOn: false,
      // 翻译源 / 目标语言
      translateSource: "google",
      translateSources: [],
      translateLang: "zh-CN",
      // 正文译文（整篇）：null 表示未翻译；'' 表示翻译中/失败回退
      translatedContent: "",
      contentTranslating: false,
      // 评论译文：comment id -> 译文
      commentTranslations: {},
      commentsTranslating: false,
      // 翻译失败提示
      translateError: "",
    };
  },
  computed: {
    hasContent() {
      return !!(this.state && String(this.state.content || "").trim());
    },
    // 正文 HTML：优先用宿主 marked 管线；宿主缺失时返回空串（模板降级为纯文本）
    // 翻译开启且有译文时，渲染译文（保持 Markdown 结构）。
    html() {
      if (!this.hasContent) return "";
      const src = this.displayContent;
      const render =
        typeof window !== "undefined" && window.__jarvisRenderMarkdown;
      if (typeof render === "function") {
        try {
          return render(src) || "";
        } catch (e) {
          console.warn("[hackernews] 渲染 Markdown 失败，降级为纯文本:", e);
        }
      }
      return "";
    },
    // 当前显示的正文文本：翻译开启且有译文时用译文，否则原文。
    displayContent() {
      if (this.translateOn && this.translatedContent) {
        return this.translatedContent;
      }
      return String((this.state && this.state.content) || "");
    },
    comments() {
      const list = Array.isArray(this.state && this.state.comments)
        ? this.state.comments
        : [];
      // 兜底：评论正文可能仍带 HTML 实体（旧状态 / 其它入口写入），渲染前统一解码
      // 翻译开启且有译文时，text 用译文（原文保留在 rawText 供切换/复制原文）。
      return list.map((c) => {
        const base =
          c && typeof c.text === "string" && c.text.includes("&")
            ? { ...c, text: decodeEntities(c.text) }
            : c;
        if (!base) return base;
        const tr =
          this.translateOn && base.id != null
            ? this.commentTranslations[base.id]
            : "";
        if (tr) return { ...base, rawText: base.text, text: tr };
        return base;
      });
    },
    // 当前可见的评论（分页展示，避免一次渲染上百条）
    visibleComments() {
      return this.comments.slice(0, this.commentLimit);
    },
    hasMoreComments() {
      return this.comments.length > this.commentLimit;
    },
    // 评论 tab 上的计数文案：已加载/总数（总数取 HN 详情里的评论数）。
    // 评论尚未到达（加载中）时不显示，避免出现「（0）」误导。
    commentsTabLabel() {
      const loaded = this.comments.length;
      const total = Number(this.state && this.state.commentsCount) || 0;
      if (!loaded && !total) return "";
      if (this.state && this.state.commentsLoading && !loaded) return "";
      if (total && total !== loaded) return `（${loaded}/${total}）`;
      return `（${loaded}）`;
    },
    updatedLabel() {
      const t = Number(this.state && this.state.updatedAt) || 0;
      if (!t) return "";
      try {
        return new Date(t).toLocaleTimeString();
      } catch (e) {
        return "";
      }
    },
  },
  mounted() {
    this._onArticle = (ev) => {
      const detail = (ev && ev.detail) || readState();
      // 新条目（hnUrl 变化）时清空译文缓存：正文译文是整篇的，评论译文按 id 存，
      // 换条目后不能沿用（否则会显示上一条目的译文）。
      const prevHnUrl = String((this.state && this.state.hnUrl) || "");
      const nextHnUrl = String(detail && detail.hnUrl || "");
      if (prevHnUrl && nextHnUrl && prevHnUrl !== nextHnUrl) {
        this.translatedContent = "";
        this.commentTranslations = {};
        this.translateError = "";
      }
      this.state = { ...detail };
      // 状态里带期望 tab 时同步；仅当状态里的 tab 发生变化时才跟随
      // （避免用户手动切 tab 后被同值事件覆盖）
      const wantTab =
        detail.tab === "comments" || detail.tab === "article" ? detail.tab : "";
      if (wantTab && wantTab !== this._lastStateTab) {
        this.tab = wantTab;
        // 切到评论时重置分页，保证从第一条开始看
        if (wantTab === "comments") this.commentLimit = COMMENT_PAGE;
      }
      // 记录「状态里的期望 tab」：只记有效值，避免 undefined 污染，
      // 否则后续同值事件会被误判为「tab 变化」而覆盖用户手动切换。
      if (wantTab) this._lastStateTab = wantTab;
      if (this.tab === "article") this.$nextTick(() => this.renderDiagrams());
      // 新状态到达（正文/评论更新）后，若翻译开关开着则补译
      if (this.translateOn) this.translateCurrent();
    };
    this._lastStateTab =
      this.state && this.state.tab === "comments" ? "comments" : "article";
    window.addEventListener(EVENT_NAME, this._onArticle);
    // 首次挂载：若已有内容（例如 pane 被重新打开），补渲染图表
    this.$nextTick(() => this.renderDiagrams());
    // 翻译：读开关/源/语言，并（若开关已开）翻译当前内容
    this.initTranslate();
  },
  beforeUnmount() {
    if (this._onArticle) window.removeEventListener(EVENT_NAME, this._onArticle);
    if (this.copyTimer) clearTimeout(this.copyTimer);
  },
  methods: {
    // 图表（mermaid/dot）占位 HTML 插入 DOM 后异步渲染
    renderDiagrams() {
      const el = this.$refs.body;
      if (!el) return;
      const render =
        typeof window !== "undefined" && window.__jarvisRenderDiagrams;
      if (typeof render !== "function") return;
      try {
        Promise.resolve(render(el)).catch(() => {});
      } catch (e) {
        /* ignore */
      }
    },
    showMoreComments() {
      this.commentLimit += COMMENT_PAGE;
      // 新显示的评论：若翻译开关开着则补译
      if (this.translateOn) this.translateComments();
    },
    switchTab(key) {
      if (this.tab === key) return;
      this.tab = key;
      if (key === "comments") this.commentLimit = COMMENT_PAGE;
      // 用户手动切 tab 后，把全局状态里的期望 tab 同步过去（只改状态、不广播事件，
      // 避免触发自身 _onArticle 造成循环），后续事件也不会把视图拉回原 tab。
      if (typeof window !== "undefined" && window.__hackernewsArticle) {
        window.__hackernewsArticle.tab = key;
        this._lastStateTab = key;
      }
      if (key === "article") this.$nextTick(() => this.renderDiagrams());
      // 切到评论 tab 时，若翻译开关开着则补译可见评论
      if (this.translateOn) this.translateCurrent();
    },
    // 写入剪贴板：优先 Clipboard API，非安全上下文回退 textarea + execCommand
    async writeClipboard(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          return true;
        } catch (e2) {
          showToast("复制失败：" + String((e2 && e2.message) || e2), "error");
          return false;
        }
      }
    },
    async copyText() {
      // 复制「当前显示的内容」：翻译开启且有译文时复制译文
      const text = String(this.displayContent || "");
      if (!text.trim()) {
        showToast("没有可复制的文字", "error");
        return;
      }
      if (!(await this.writeClipboard(text))) return;
      this.copied = true;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copied = false;
      }, 1500);
      showToast("已复制到剪贴板", "success");
    },
    // 复制当前已加载的评论（按「作者 · 时间」+ 正文 + 缩进层级拼成纯文本）
    async copyComments() {
      const list = this.comments || [];
      if (!list.length) {
        showToast("没有可复制的评论", "error");
        return;
      }
      const text = list
        .map((c) => {
          const indent = "  ".repeat(Math.max(0, Number(c.depth) || 0));
          const head = [c.by || "匿名", c.time || ""].filter(Boolean).join(" · ");
          const body = String(c.text || "").split("\n").join("\n" + indent);
          return `${indent}${head}\n${indent}${body}`;
        })
        .join("\n\n");
      if (!(await this.writeClipboard(text))) return;
      this.copied = true;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copied = false;
      }, 1500);
      showToast(`已复制 ${list.length} 条评论`, "success");
    },
    async refresh() {
      if (this.state.loading) return;
      const r = await window.__hackernewsRefreshArticle();
      if (r && r.success === false) showToast(r.error || "重新抓取失败", "error");
      else showToast("已重新抓取原文", "success");
    },
    openSource() {
      const url = String((this.state && this.state.url) || "");
      if (!url) return;
      try {
        window.open(url, "_blank", "noopener");
      } catch (e) {
        /* ignore */
      }
    },
    openHnDiscussion() {
      const url = String((this.state && this.state.hnUrl) || "");
      if (!url) return;
      try {
        window.open(url, "_blank", "noopener");
      } catch (e) {
        /* ignore */
      }
    },
    // 复制链接：优先复制原文链接；纯文本帖（无外链）复制 HN 讨论链接
    async copyLink() {
      const st = this.state || {};
      const url = String(st.url || "");
      const hnUrl = String(st.hnUrl || "");
      const target = url && url !== hnUrl ? url : hnUrl || url;
      if (!target) {
        showToast("没有可复制的链接", "error");
        return;
      }
      if (!(await this.writeClipboard(target))) return;
      showToast("已复制链接", "success");
    },
    // 导出用状态：把「当前显示的内容」（译文/原文）与评论译文合并成导出状态。
    // 导出跟随当前显示：翻译开启时导出译文，关闭时导出原文。
    exportState() {
      const st = this.state || {};
      const content = this.displayContent;
      const comments = (this.comments || []).map((c) => ({
        ...c,
        // 导出用 text 即「当前显示文本」（翻译开启时已是译文）
        text: c.text,
      }));
      return { ...st, content, comments };
    },
    // 导出为图片（正文 + 评论合成 PNG，优先复制到剪贴板）
    async exportImage() {
      if (!this.hasContent && !this.comments.length) {
        showToast("没有可导出的内容", "error");
        return;
      }
      showToast("正在生成图片…", "success");
      const r = await exportPaneImage(this.exportState());
      if (!r || !r.ok) {
        showToast((r && r.error) || "导出失败", "error");
        return;
      }
      const tip =
        r.mode === "clipboard"
          ? "图片已复制到剪贴板"
          : r.mode === "clipboard+download"
            ? "图片已复制并下载"
            : "已下载图片";
      showToast(tip, "success");
    },
    // 导出为 PDF（浏览器打印 → 另存为 PDF）
    async exportPdf() {
      if (!this.hasContent && !this.comments.length) {
        showToast("没有可导出的内容", "error");
        return;
      }
      const r = await exportPanePdf(this.exportState());
      if (!r || !r.ok) {
        showToast((r && r.error) || "导出 PDF 失败", "error");
        return;
      }
      showToast("已打开打印对话框，选择「另存为 PDF」即可导出", "success");
    },
    // AI 分析：把条目信息 + 正文（裁剪）+ 评论（裁剪）交给 Agent，
    // 复用宿主创建 Agent 弹窗（默认勾选极速模式），用户确认后创建。
    async aiAnalyze() {
      if (this.aiBusy) return;
      const st = this.state || {};
      if (!st.title && !st.url && !st.hnUrl) {
        showToast("请先打开一个 HN 条目", "error");
        return;
      }
      const openModal =
        typeof window !== "undefined" && window.__jarvisOpenCreateAgentModal;
      if (typeof openModal !== "function") {
        showToast("宿主未提供创建 Agent 通道，请更新 Jarvis 前端", "error");
        return;
      }
      this.aiBusy = true;
      try {
        const prompt = buildAnalysisPrompt(st);
        const shortTitle = String(st.title || "HN 条目").slice(0, 24);
        const r = await openModal({
          agentType: "agent",
          workingDir: "~",
          task: prompt,
          name: `HN 分析-${shortTitle}`.slice(0, 60),
          nodeId: st.nodeId || "master",
          // 默认打开极速模式（用户仍可在弹窗内取消勾选）
          quickMode: true,
        });
        if (r && r.confirmed) showToast("已创建 Agent 分析该条目", "success");
      } catch (e) {
        showToast("AI 分析失败: " + String((e && e.message) || e), "error");
      } finally {
        this.aiBusy = false;
      }
    },
    closePane() {
      const r = window.__hackernewsCloseArticlePane();
      if (r && r.success === false) showToast(r.error || "关闭失败", "error");
    },
    // ===== 翻译（纯前端）=====
    // 初始化：读 localStorage 里的开关/翻译源/语言，并确保翻译模块已加载。
    async initTranslate() {
      try {
        this.translateOn = localStorage.getItem("jarvis_hn_translate_enabled") === "1";
        this.translateLang = localStorage.getItem("jarvis_hn_translate_lang") || "zh-CN";
        this.translateSource =
          localStorage.getItem("jarvis_hn_translate_source") || "google";
      } catch (e) {
        /* ignore */
      }
      const T = await ensureTranslate();
      if (!T) return;
      this.translateSources = T.sourceList ? T.sourceList() : [];
      if (!this.translateSources.find((s) => s.id === this.translateSource)) {
        this.translateSource = T.getSourceId ? T.getSourceId() : "google";
      }
      if (this.translateOn) this.translateCurrent();
    },
    // 切换「译文 / 原文」：立即生效（已缓存的不再请求）。
    async toggleTranslate() {
      this.translateOn = !this.translateOn;
      try {
        localStorage.setItem(
          "jarvis_hn_translate_enabled",
          this.translateOn ? "1" : "0",
        );
      } catch (e) {
        /* ignore */
      }
      this.translateError = "";
      if (this.translateOn) await this.translateCurrent();
    },
    // 切换翻译源：保存并重译当前内容。
    async onTranslateSourceChange() {
      try {
        localStorage.setItem("jarvis_hn_translate_source", this.translateSource);
      } catch (e) {
        /* ignore */
      }
      this.translateError = "";
      if (this.translateOn) await this.translateCurrent();
    },
    // 翻译「当前 tab 的内容」：正文 tab 译正文，评论 tab 译评论。
    async translateCurrent() {
      if (!this.translateOn) return;
      if (this.tab === "comments") await this.translateComments();
      else await this.translateArticle();
    },
    // 若实际使用的翻译源与用户所选不同（主源被限流，自动降级），给出提示。
    _noteSourceFallback(out) {
      const used = out && out.sourceUsed;
      if (!used || used === this.translateSource) {
        this.translateError = "";
        return;
      }
      const find = (id) =>
        ((this.translateSources || []).find((s) => s.id === id) || {}).label || id;
      this.translateError =
        `「${find(this.translateSource)}」不可用，已自动改用「${find(used)}」`;
    },
    // 翻译正文（整篇 Markdown）：译文按 Markdown 渲染，保持结构。
    async translateArticle() {
      const content = String((this.state && this.state.content) || "");
      if (!content.trim() || this.contentTranslating) return;
      if (this.translatedContent) return; // 已有译文
      const T = await ensureTranslate();
      if (!T) return;
      this.contentTranslating = true;
      this.translateError = "";
      try {
        const out = await T.translateTexts([content], {
          source: this.translateSource,
          lang: this.translateLang,
        });
        if (out[0] && out[0].trim()) {
          this.translatedContent = out[0];
        }
        this._noteSourceFallback(out);
      } catch (e) {
        this.translateError = "正文翻译失败: " + String((e && e.message) || e);
      } finally {
        this.contentTranslating = false;
        this.$nextTick(() => this.renderDiagrams());
      }
    },
    // 翻译评论（只译当前可见的、还没译文的评论；批量一次请求）。
    async translateComments() {
      const list = this.state && Array.isArray(this.state.comments) ? this.state.comments : [];
      if (!list.length || this.commentsTranslating) return;
      const T = await ensureTranslate();
      if (!T) return;
      // 只译「当前可见」的评论（分页内），避免一次请求太多。
      // 注意：必须从原始 list 取原文（visibleComments 的 text 可能已是译文，会造成译文再翻译）。
      const visibleIds = new Set(
        (this.visibleComments || list.slice(0, this.commentLimit))
          .filter((c) => c && c.id != null)
          .map((c) => c.id),
      );
      const todo = list.filter(
        (c) =>
          c &&
          c.id != null &&
          visibleIds.has(c.id) &&
          String(c.text || "").trim() &&
          !this.commentTranslations[c.id],
      );
      if (!todo.length) return;
      this.commentsTranslating = true;
      this.translateError = "";
      try {
        const texts = todo.map((c) => {
          const t = String(c.text || "");
          return t.includes("&") ? decodeEntities(t) : t;
        });
        const out = await T.translateTexts(texts, {
          source: this.translateSource,
          lang: this.translateLang,
        });
        const next = { ...this.commentTranslations };
        todo.forEach((c, i) => {
          if (out[i] && out[i].trim()) next[c.id] = out[i];
        });
        this.commentTranslations = next;
        this._noteSourceFallback(out);
      } catch (e) {
        this.translateError = "评论翻译失败: " + String((e && e.message) || e);
      } finally {
        this.commentsTranslating = false;
      }
    },
  },
  template: `
  <div class="hn-article-pane">
    <div class="hn-article-toolbar">
      <span class="hn-article-title" :title="state.title">{{ state.title || '原文正文' }}</span>
      <span v-if="updatedLabel" class="hn-article-meta">更新于 {{ updatedLabel }}</span>
      <span class="hn-article-actions">
        <button class="icon-btn" title="重新抓取" :disabled="state.loading || !state.url || state.url === state.hnUrl" @click="refresh">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 1 1-2.64-6.36"></path>
            <path d="M21 3v6h-6"></path>
          </svg>
        </button>
        <button class="icon-btn"
          :title="tab==='comments' ? '复制评论' : (copied ? '已复制' : '复制文字')"
          :disabled="tab==='comments' ? !comments.length : !hasContent"
          @click="tab==='comments' ? copyComments() : copyText()">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
        </button>
        <button class="icon-btn" title="复制链接" :disabled="!state.url && !state.hnUrl" @click="copyLink">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
          </svg>
        </button>
        <button class="icon-btn" title="导出图片" :disabled="!hasContent && !comments.length" @click="exportImage">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
            <circle cx="8.5" cy="8.5" r="1.5"></circle>
            <path d="M21 15l-5-5L5 21"></path>
          </svg>
        </button>
        <button class="icon-btn" title="导出 PDF" :disabled="!hasContent && !comments.length" @click="exportPdf">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <path d="M14 2v6h6"></path>
            <path d="M9 15h6"></path>
            <path d="M9 18h4"></path>
          </svg>
        </button>
        <button class="icon-btn" title="AI 分析（极速模式）" :disabled="aiBusy || (!state.title && !state.url && !state.hnUrl)" @click="aiAnalyze">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"></path>
            <path d="M18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z"></path>
          </svg>
        </button>
        <button class="icon-btn" title="在浏览器打开原文" :disabled="!state.url || state.url === state.hnUrl" @click="openSource">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
            <path d="M15 3h6v6"></path>
            <path d="M10 14L21 3"></path>
          </svg>
        </button>
        <button class="icon-btn" title="在浏览器打开 HN 讨论" :disabled="!state.hnUrl" @click="openHnDiscussion">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>
          </svg>
        </button>
        <button class="icon-btn" title="关闭此区域" @click="closePane">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 6L6 18"></path>
            <path d="M6 6l12 12"></path>
          </svg>
        </button>
      </span>
    </div>
    <div v-if="!state.title && !state.url" class="hn-article-hint">
      在左侧 Hacker News 列表中点击条目，即可在此区域查看原文正文与 HN 评论。
    </div>
    <template v-else>
      <div class="hn-article-tabs">
        <button class="hn-tab" :class="{active: tab==='article'}" @click="switchTab('article')">
          原文正文<span v-if="state.loading" class="hn-tab-loading">…</span>
          <span v-else-if="state.error" class="hn-tab-error" title="原文抓取失败">!</span>
        </button>
        <button class="hn-tab" :class="{active: tab==='comments'}" @click="switchTab('comments')">
          HN 评论<span v-if="commentsTabLabel">{{ commentsTabLabel }}</span>
          <span v-if="state.commentsLoading" class="hn-tab-loading">…</span>
          <span v-else-if="state.commentsError" class="hn-tab-error" title="评论加载失败">!</span>
        </button>
        <span class="hn-translate-bar">
          <button class="hn-translate-btn" :class="{active: translateOn}" @click="toggleTranslate"
            :title="translateOn ? '当前显示中文译文，点击切回英文原文' : '点击把当前内容翻译成中文（浏览器直连翻译 API）'">
            {{ translateOn ? '译文' : '原文' }}
          </button>
          <select class="hn-translate-src" v-model="translateSource" @change="onTranslateSourceChange"
            title="翻译源（可配置多个，切换后自动重译）">
            <option v-for="s in translateSources" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
          <span v-if="translateOn && (contentTranslating || commentsTranslating)" class="hn-translate-loading">翻译中…</span>
        </span>
      </div>
      <div v-if="translateError" class="hn-article-error">{{ translateError }}</div>
      <div class="hn-article-body">
        <template v-if="tab==='article'">
          <div v-if="state.loading" class="hn-article-hint">
            {{ hasContent ? '正在重新抓取原文…' : '正在抓取原文…' }}
          </div>
          <div v-else-if="state.error" class="hn-article-error">
            {{ state.error }}
            <div v-if="comments.length" class="hn-article-error-tip">
              原文抓取失败，但已加载 {{ comments.length }} 条 HN 评论。
              <button class="hn-inline-link" @click="switchTab('comments')">查看 HN 评论 →</button>
            </div>
          </div>
          <div v-else-if="!hasContent" class="hn-article-hint">
            该条目没有可展示的正文（纯文本帖或原文不可抓取）。
            <template v-if="comments.length">
              已加载 {{ comments.length }} 条 HN 评论。
              <button class="hn-inline-link" @click="switchTab('comments')">查看 HN 评论 →</button>
            </template>
          </div>
          <div v-else-if="html" ref="body" class="md-preview-content message-body markdown-content" v-html="html"></div>
          <pre v-else ref="body" class="hn-article-plain">{{ state.content }}</pre>
        </template>
        <template v-else>
          <div v-if="state.commentsLoading" class="hn-article-hint">加载评论中…</div>
          <div v-else-if="!comments.length" class="hn-article-hint">
            {{ state.commentsError || '暂无评论。' }}
          </div>
          <div v-else class="hn-comments">
            <div v-if="state.commentsError" class="hn-article-error">{{ state.commentsError }}</div>
            <div v-for="c in visibleComments" :key="c.id" class="hn-comment"
              :style="{marginLeft: ((c.depth||0)*16)+'px'}">
              <div class="hn-comment-meta">{{ c.by }} · {{ c.time }}</div>
              <div class="hn-comment-text">{{ c.text }}</div>
            </div>
            <div v-if="hasMoreComments" class="hn-comments-more">
              <button class="hn-more-btn" @click="showMoreComments">
                显示更多评论（已显示 {{ visibleComments.length }} / {{ comments.length }}）
              </button>
            </div>
          </div>
        </template>
      </div>
    </template>
  </div>
  `,
};

// 组件样式：注入一次（宿主 pane 容器不提供插件样式，插件须自带）。
// 正文排版复用宿主全局 .md-preview-content / .message-body.markdown-content 规则，
// 这里只补容器布局、工具条、标签页与评论（并覆盖 .workspace-panel 继承下来的 user-select:none）。
const STYLE_ID = "hackernews-article-pane-style";
const PANE_CSS = `
.hn-article-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  height: 100%;
  background: var(--color-bg-primary, #1e1e1e);
  color: var(--color-text-primary, #e0e0e0);
  user-select: text;
  -webkit-user-select: text;
}
.hn-article-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  min-height: 28px;
  padding: 2px 8px;
  border-bottom: 0.5px solid var(--color-border-subtle, #333);
  background: var(--color-bg-secondary, #252526);
}
.hn-article-title {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hn-article-toolbar .hn-article-title {
  /* 标题已同步到宿主 pane 头部，这里只作补充显示（窄宽度下省略） */
  color: var(--color-text-secondary, #b8c2cc);
  font-weight: 500;
}
.hn-article-meta {
  flex: 0 0 auto;
  font-size: 11px;
  color: #8ba3b8;
}
.hn-article-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.hn-article-actions .icon-btn {
  width: 24px;
  height: 24px;
  min-width: 24px;
  min-height: 24px;
  padding: 0;
  border-radius: 6px;
  background: transparent;
}
.hn-article-actions .icon-btn:hover:not(:disabled) {
  background: var(--color-bg-tertiary, #333);
}
.hn-article-actions .icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.hn-article-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 4px 8px;
  border-bottom: 0.5px solid var(--color-border-subtle, #333);
  background: var(--color-bg-secondary, #252526);
}
.hn-tab {
  padding: 3px 10px;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 11px;
  background: transparent;
  color: #9aa7b4;
}
.hn-tab:hover {
  background: var(--color-bg-tertiary, #333);
}
.hn-tab.active {
  background: #0b5fff;
  color: #fff;
}
.hn-article-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}
.hn-article-body .md-preview-content {
  padding: 16px 20px;
  user-select: text;
  -webkit-user-select: text;
}
.hn-article-hint {
  padding: 24px 20px;
  font-size: 12px;
  color: #8ba3b8;
}
.hn-article-error {
  margin: 16px 20px;
  padding: 10px 12px;
  font-size: 12px;
  color: #f87171;
  background: rgba(248, 113, 113, 0.08);
  border: 0.5px solid rgba(248, 113, 113, 0.35);
  border-radius: 6px;
  white-space: pre-wrap;
}
.hn-article-error-tip {
  margin-top: 6px;
  color: #9aa7b4;
}
.hn-inline-link {
  padding: 0;
  border: none;
  background: transparent;
  color: #58a6ff;
  font-size: 12px;
  cursor: pointer;
}
.hn-inline-link:hover {
  text-decoration: underline;
}
.hn-article-plain {
  margin: 0;
  padding: 16px 20px;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'Consolas', 'Microsoft YaHei', monospace;
  color: var(--color-text-primary, #e0e0e0);
}
.hn-comments {
  padding: 12px 16px;
}
.hn-comment {
  padding: 6px 8px;
  margin-bottom: 6px;
  background: var(--color-bg-secondary, #252526);
  border-radius: 6px;
  border-left: 2px solid #3a3a3a;
}
.hn-comment-meta {
  font-size: 11px;
  color: #58a6ff;
}
.hn-tab-error {
  margin-left: 3px;
  color: #f87171;
  font-weight: 700;
}
.hn-tab-loading {
  margin-left: 2px;
  opacity: 0.7;
}
.hn-comments-more {
  padding: 8px 0 16px;
  text-align: center;
}
.hn-more-btn {
  padding: 4px 12px;
  border: 0.5px solid var(--color-border-subtle, #3a3a3a);
  border-radius: 6px;
  background: var(--color-bg-secondary, #252526);
  color: #9aa7b4;
  font-size: 11px;
  cursor: pointer;
}
.hn-more-btn:hover {
  background: var(--color-bg-tertiary, #333);
  color: #e0e0e0;
}
.hn-comment-text {
  font-size: 12px;
  color: #ccc;
  white-space: pre-wrap;
  margin-top: 2px;
}
.hn-translate-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex: 0 0 auto;
}
.hn-translate-btn {
  padding: 2px 8px;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  font-size: 11px;
  background: #333;
  color: #ddd;
}
.hn-translate-btn.active {
  background: #0b5fff;
  color: #fff;
}
.hn-translate-src {
  padding: 2px 4px;
  background: #1e1e1e;
  color: #ddd;
  border: 1px solid #444;
  border-radius: 4px;
  font-size: 11px;
  max-width: 130px;
}
.hn-translate-loading {
  font-size: 11px;
  color: #8ba3b8;
}
`;
function injectStyle() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = PANE_CSS;
  document.head.appendChild(style);
}

injectStyle();
installGlobalHooks();

export default paneComponent;
