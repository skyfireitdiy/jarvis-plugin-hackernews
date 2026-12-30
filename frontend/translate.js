// hackernews 插件前端翻译模块（纯前端，无后端依赖）。
//
// 为什么单独成文件：翻译逻辑被 sidebar_view.js（列表标题）与 pane_view.js
// （正文 + 评论）共用。宿主用 Blob URL + import() 加载插件 JS，Blob module
// 无法解析相对路径 import，因此本模块不通过 import 引入，而是挂到
// window.__hackernewsTranslate 上（全局单例），两个 view 各自在需要时取用。
//
// 加载方式：宿主加载前端扩展时按 config.yaml 声明顺序加载 sidebar_view.js /
// pane_view.js；本模块由这两个文件在模块顶层「确保已安装」——若 window 上还没有
// 该单例，就用 fetch 拉本文件源码并 eval 安装（同源 /api/plugins/.../frontend/
// translate.js，宿主已提供该静态文件端点）。这样无论谁先加载都能拿到。
//
// 设计要点：
//   - 翻译源可配置（localStorage: jarvis_hn_translate_source），内置
//     google / google_clients5 / simplytranslate_iciba / mymemory；
//   - 自动降级：主源被限流（302 跳验证页 / 429 / 403）或译文异常时，
//     按 FALLBACK_ORDER 自动换下一个源重试，并在结果 .sourceUsed 上标注实际源；
//   - 批量翻译：多条文本用唯一分隔符拼接后一次请求（分隔符实测不被翻译、可原样切回）；
//   - 缓存：Map，key = 源 + 目标语言 + 原文，命中不发请求；
//   - 失败容错：抛错由调用方决定（一般是回退原文并提示），不阻塞 UI；
//   - 长文本分块：按字符上限切块（google 上限宽松，mymemory 250、iciba 1800）。
const SOURCE_KEY = "jarvis_hn_translate_source";
const ENABLED_KEY = "jarvis_hn_translate_enabled";
const LANG_KEY = "jarvis_hn_translate_lang";
const DEFAULT_SOURCE = "google";
const DEFAULT_LANG = "zh-CN";
// 批量翻译时用于拼接多条文本的分隔符：实测 Google/MyMemory 都不会翻译它，
// 且能原样切回（含空行、多段落文本也能正确还原）。
const SEP = "\n__HNSEP__\n";
// 单次请求的字符上限（保守值）：google 实测 20 万字符可用，这里留足余量；
// mymemory 实测 300 字符以上会「成功但返回被截断的译文」（responseStatus 仍 200），
// 这里压到 250 并配截断检测；iciba 实测 2000 可用、4000 直接失败。
const MAX_CHARS = { google: 4000, mymemory: 250, iciba: 1800 };

// ===== 翻译源实现 =====
// 每个源：{ id, label, maxChars, translate(texts, targetLang) -> Promise<string[]> }
// translate 接收「文本数组」，返回等长译文数组（顺序一一对应）。
// 检测 Google 的「被限流」响应：gtx 端点在浏览器里被判定为异常流量时会
// 302 跳到 google.com/sorry（验证码页），或直接 429。fetch 默认跟随跳转，
// 此时 resp.ok 仍为 true 但 body 是 HTML，json() 会抛 SyntaxError——必须显式识别。
function assertNotBlocked(resp, name) {
  if (resp && resp.redirected) {
    throw new Error(
      name + " 被限流（已跳转到验证页），请稍后重试或切换翻译源",
    );
  }
  if (resp && resp.status === 429) {
    throw new Error(name + " 请求过于频繁（429），请稍后重试或切换翻译源");
  }
  if (resp && resp.status === 403) {
    throw new Error(name + " 拒绝访问（403），请稍后重试或切换翻译源");
  }
}

const SOURCES = {
  // Google 翻译免费端点（gtx，无需 key，支持 CORS）。
  // 返回 [[[译文, 原文, ...], ...], null, "en", ...]，拼接 d[0][i][0] 得全文。
  google: {
    id: "google",
    label: "Google 翻译",
    maxChars: MAX_CHARS.google,
    async translate(texts, targetLang) {
      const list = (texts || []).map((t) => String(t == null ? "" : t));
      if (!list.length) return [];
      const q = list.join(SEP);
      const url =
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" +
        encodeURIComponent(targetLang || DEFAULT_LANG) +
        "&dt=t";
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "q=" + encodeURIComponent(q),
      });
      assertNotBlocked(resp, "Google 翻译");
      if (!resp.ok) throw new Error("Google 翻译请求失败: HTTP " + resp.status);
      const data = await resp.json();
      const segs = (data && data[0]) || [];
      let out = "";
      for (const s of segs) {
        if (s && typeof s[0] === "string") out += s[0];
      }
      // 空译文当失败处理（上游可能返回空数组/空串，继续换源比返回空更好）
      if (q.trim() && !out.trim()) throw new Error("Google 翻译返回空译文");
      return splitBySep(out, list.length);
    },
  },
  // Google 翻译的另一个端点（clients5，Edge 浏览器翻译用的那个）。
  // 与 gtx 同域但走不同配额通道：gtx 被限流时 clients5 往往仍可用。
  // 返回 {sentences:[{trans, orig}], src}，拼 sentences[].trans 得全文。
  google_clients5: {
    id: "google_clients5",
    label: "Google 翻译（clients5 备用）",
    maxChars: MAX_CHARS.google,
    async translate(texts, targetLang) {
      const list = (texts || []).map((t) => String(t == null ? "" : t));
      if (!list.length) return [];
      const q = list.join(SEP);
      const url =
        "https://translate.googleapis.com/translate_a/single?client=clients5&sl=auto&tl=" +
        encodeURIComponent(targetLang || DEFAULT_LANG) +
        "&dt=t&dj=1";
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "q=" + encodeURIComponent(q),
      });
      assertNotBlocked(resp, "Google 翻译(clients5)");
      if (!resp.ok) {
        throw new Error("Google 翻译(clients5)请求失败: HTTP " + resp.status);
      }
      const data = await resp.json();
      const segs = (data && data.sentences) || [];
      let out = "";
      for (const s of segs) {
        if (s && typeof s.trans === "string") out += s.trans;
      }
      if (q.trim() && !out.trim()) {
        throw new Error("Google 翻译(clients5)返回空译文");
      }
      return splitBySep(out, list.length);
    },
  },
  // MyMemory 免费端点（无需 key，支持 CORS，有配额）。
  // 返回 {responseData:{translatedText}, responseStatus, quotaFinished}。
  mymemory: {
    id: "mymemory",
    label: "MyMemory（免费，有配额）",
    maxChars: MAX_CHARS.mymemory,
    async translate(texts, targetLang) {
      const list = (texts || []).map((t) => String(t == null ? "" : t));
      if (!list.length) return [];
      const q = list.join(SEP);
      const langpair = "en|" + (targetLang || DEFAULT_LANG);
      const url =
        "https://api.mymemory.translated.net/get?q=" +
        encodeURIComponent(q) +
        "&langpair=" +
        encodeURIComponent(langpair);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error("MyMemory 请求失败: HTTP " + resp.status);
      const data = await resp.json();
      if (data && data.quotaFinished) {
        throw new Error("MyMemory 今日配额已用完，请切换翻译源");
      }
      const status = Number(data && data.responseStatus) || 0;
      if (status && status !== 200) {
        throw new Error(
          "MyMemory 返回错误: " + ((data && data.responseDetails) || status),
        );
      }
      const out = String(
        (data && data.responseData && data.responseData.translatedText) || "",
      );
      // 截断检测：MyMemory 在请求过长时会「成功」返回一段被截断的译文
      // （responseStatus 仍为 200，译文只有十几个字符），必须识别出来当失败处理，
      // 否则会把残缺译文写进缓存、污染后续所有查询。
      // 判据：译文长度相对原文过短（中英互译长度比通常 > 0.15），且原文不短。
      const qLen = q.length;
      if (qLen >= 120 && out.length > 0 && out.length < qLen * 0.15) {
        throw new Error("MyMemory 译文被截断（请求过长），请切换翻译源");
      }
      return splitBySep(out, list.length);
    },
  },
  // SimplyTranslate 的 iciba 引擎（无需 key，支持 CORS，无配额）。
  // 返回 {translated_text, source_language}；实测 2000 字符可用、4000 会失败。
  // 局限：词典式翻译，个别短语可能不译（原样返回）。
  simplytranslate_iciba: {
    id: "simplytranslate_iciba",
    label: "SimplyTranslate(iciba)",
    maxChars: MAX_CHARS.iciba,
    async translate(texts, targetLang) {
      const list = (texts || []).map((t) => String(t == null ? "" : t));
      if (!list.length) return [];
      const q = list.join(SEP);
      const url =
        "https://simplytranslate.org/api/translate?engine=iciba&from=auto&to=" +
        encodeURIComponent(targetLang || DEFAULT_LANG) +
        "&text=" +
        encodeURIComponent(q);
      const resp = await fetch(url);
      assertNotBlocked(resp, "SimplyTranslate");
      if (!resp.ok) throw new Error("SimplyTranslate 请求失败: HTTP " + resp.status);
      const data = await resp.json();
      const out = String((data && data.translated_text) || "");
      if (!out.trim()) throw new Error("SimplyTranslate 返回空译文");
      return splitBySep(out, list.length);
    },
  },
};

// 按分隔符把译文切成与输入等长的数组。
// 若切分结果数量不符（翻译源改写了分隔符 / 截断），尽力而为：能对齐就对齐，
// 对不齐时把整段译文塞给第一条、其余留空（避免错位）。
function splitBySep(text, expected) {
  const str = String(text == null ? "" : text);
  if (expected <= 1) return [str];
  const parts = str.split(SEP);
  if (parts.length === expected) return parts;
  const out = new Array(expected).fill("");
  for (let i = 0; i < Math.min(parts.length, expected); i++) out[i] = parts[i];
  return out;
}

// ===== 配置读写（localStorage，键用 jarvis_hn_ 前缀避免与宿主冲突）=====
function readLS(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v;
  } catch (e) {
    return fallback;
  }
}
function writeLS(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (e) {
    /* ignore */
  }
}
function getSourceId() {
  const id = readLS(SOURCE_KEY, DEFAULT_SOURCE);
  return SOURCES[id] ? id : DEFAULT_SOURCE;
}
function setSourceId(id) {
  writeLS(SOURCE_KEY, SOURCES[id] ? id : DEFAULT_SOURCE);
}
function getTargetLang() {
  return readLS(LANG_KEY, DEFAULT_LANG) || DEFAULT_LANG;
}
function setTargetLang(lang) {
  writeLS(LANG_KEY, String(lang || DEFAULT_LANG));
}
// 全局翻译开关（列表标题 / 正文 / 评论共用；用户可在 sidebar 里切换）
function isEnabled() {
  return readLS(ENABLED_KEY, "0") === "1";
}
function setEnabled(on) {
  writeLS(ENABLED_KEY, on ? "1" : "0");
}

// ===== 缓存 =====
// key = 源 id + 目标语言 + 原文；value = 译文。
const cache = new Map();
const CACHE_LIMIT = 2000;

function cacheKey(sourceId, lang, text) {
  return sourceId + "\u0000" + lang + "\u0000" + text;
}
function cacheGet(sourceId, lang, text) {
  return cache.get(cacheKey(sourceId, lang, text));
}
function cacheSet(sourceId, lang, text, translated) {
  if (cache.size >= CACHE_LIMIT) {
    // 简单淘汰：清掉最早插入的一批（Map 保持插入顺序）
    const drop = Math.floor(CACHE_LIMIT / 2);
    let i = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (++i >= drop) break;
    }
  }
  cache.set(cacheKey(sourceId, lang, text), translated);
}

// ===== 分块 =====
// 把长文本按 maxChars 切块（优先在换行/句号处切，避免切断单词）。
function chunkText(text, maxChars) {
  const str = String(text || "");
  const limit = Math.max(200, Number(maxChars) || 4000);
  if (str.length <= limit) return [str];
  const chunks = [];
  let rest = str;
  while (rest.length > limit) {
    let cut = limit;
    // 优先在换行处切
    const nl = rest.lastIndexOf("\n", limit);
    if (nl > limit * 0.6) cut = nl + 1;
    else {
      // 其次在句号/问号/感叹号后切
      const m = rest.slice(0, limit).match(/[.!?。！？]\s/g);
      if (m) {
        const last = rest.lastIndexOf(m[m.length - 1], limit);
        if (last > limit * 0.6) cut = last + m[m.length - 1].length;
      } else {
        // 最后在空格处切
        const sp = rest.lastIndexOf(" ", limit);
        if (sp > limit * 0.6) cut = sp + 1;
      }
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// 翻译源降级顺序：主源被限流（302/429/403）时按此顺序自动换下一个。
// 顺序按「稳定度」排：clients5 端点（Edge 浏览器翻译用）限流阈值更宽松，
// gtx 在浏览器里更容易被判为异常流量；MyMemory 有每日配额且长文本会截断，
// 放最后兜底；iciba 无配额但词典式翻译质量一般，排在 mymemory 之前。
const FALLBACK_ORDER = [
  "google_clients5",
  "google",
  "simplytranslate_iciba",
  "mymemory",
];

// 判断错误是否属于「限流/被拒/译文异常」，这类错误值得换源重试；
// 网络错误、解析错误等也同样可以换源重试（换源成本低）。
function isRetryableError(e) {
  const msg = String((e && e.message) || e || "");
  return /限流|429|403|请求失败|HTTP|拒绝访问|配额|截断|空译文|Failed to fetch|NetworkError|Unexpected token|JSON/i.test(
    msg,
  );
}

// ===== 对外 API =====
// 翻译「多条文本」：返回等长译文数组；带缓存（命中不发请求）。
// 分块策略：把未命中的文本按 maxChars 拼批，每批一次请求；
// 单条超过 maxChars 的文本先切块翻译再拼回。
// 降级：主源失败（限流/配额）时自动按 FALLBACK_ORDER 换源重试，
// 并在返回结果的 .sourceUsed 上标注实际使用的源（供 UI 提示）。
async function translateTexts(texts, opts) {
  const list = (texts || []).map((t) => String(t == null ? "" : t));
  const o = opts || {};
  const requestedId = o.source || getSourceId();
  const lang = o.lang || getTargetLang();
  // 候选源顺序：用户选的源优先，其后按 FALLBACK_ORDER 补齐（去重）
  const candidates = [];
  const pushCand = (id) => {
    if (id && SOURCES[id] && !candidates.includes(id)) candidates.push(id);
  };
  pushCand(requestedId);
  FALLBACK_ORDER.forEach(pushCand);
  Object.keys(SOURCES).forEach(pushCand);

  let lastErr = null;
  for (const sourceId of candidates) {
    try {
      const out = await translateWithSource(list, sourceId, lang, o);
      out.sourceUsed = sourceId;
      return out;
    } catch (e) {
      lastErr = e;
      // 只在「值得换源」的错误上继续尝试下一个源
      if (!isRetryableError(e)) throw e;
    }
  }
  throw lastErr || new Error("翻译失败：没有可用的翻译源");
}

// 用指定源翻译（内部实现：缓存 + 分块 + 批量）。
async function translateWithSource(list, sourceId, lang, o) {
  const source = SOURCES[sourceId] || SOURCES[DEFAULT_SOURCE];
  const result = new Array(list.length).fill("");
  // 先查缓存
  const pending = []; // { index, text }
  for (let i = 0; i < list.length; i++) {
    const text = list[i];
    if (!text.trim()) {
      result[i] = text;
      continue;
    }
    const hit = cacheGet(sourceId, lang, text);
    if (hit != null) {
      result[i] = hit;
    } else {
      pending.push({ index: i, text });
    }
  }
  if (!pending.length) return result;

  // 超长文本单独切块（每块作为独立条目参与批量，翻译后拼回）
  const batches = []; // { items: [{index, text}], chars }
  let cur = [];
  let curChars = 0;
  const maxChars = source.maxChars || 4000;
  for (const p of pending) {
    if (p.text.length > maxChars) {
      // 先冲掉当前批
      if (cur.length) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      const chunks = chunkText(p.text, maxChars);
      // 每块单独成批（不与其他文本混拼，便于拼回）
      for (const ch of chunks) {
        batches.push([{ index: p.index, text: ch, chunk: true }]);
      }
      continue;
    }
    const add = p.text.length + SEP.length;
    if (cur.length && curChars + add > maxChars) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(p);
    curChars += add;
  }
  if (cur.length) batches.push(cur);

  // 逐批请求（串行，避免触发限流）
  for (const batch of batches) {
    const texts = batch.map((b) => b.text);
    let out;
    try {
      out = await source.translate(texts, lang);
    } catch (e) {
      // 限流/配额类错误：无论批多大都向上抛，让上层换源重试（换源能救回来）；
      // 其它错误：单条批抛错（错误要能冒到 UI），多条批留空（避免一条坏文本拖垮整页）
      if (isRetryableError(e) || batch.length === 1) throw e;
      out = new Array(batch.length).fill("");
    }
    for (let i = 0; i < batch.length; i++) {
      const b = batch[i];
      const tr = out[i] == null ? "" : String(out[i]);
      if (b.chunk) {
        // 切块：把各块译文累加到该 index（首块前该 index 为空串）
        result[b.index] = (result[b.index] || "") + tr;
      } else {
        result[b.index] = tr;
      }
    }
  }
  // 写缓存（只缓存完整译文；空译文不缓存，便于重试）
  for (const p of pending) {
    const tr = result[p.index];
    if (tr && tr.trim()) cacheSet(sourceId, lang, p.text, tr);
  }
  return result;
}

// 翻译单条文本（便捷封装）：失败时抛错。
async function translateText(text, opts) {
  const out = await translateTexts([text], opts);
  return out[0] == null ? "" : out[0];
}

// 清空缓存（切换翻译源/语言后可调用；当前实现里缓存 key 含源+语言，无需清）
function clearCache() {
  cache.clear();
}

// ===== 安装到 window（全局单例）=====
function install() {
  if (typeof window === "undefined") return null;
  const api = {
    SOURCES,
    SEP,
    DEFAULT_SOURCE,
    DEFAULT_LANG,
    getSourceId,
    setSourceId,
    getTargetLang,
    setTargetLang,
    isEnabled,
    setEnabled,
    translateTexts,
    translateText,
    clearCache,
    sourceList() {
      return Object.keys(SOURCES).map((id) => ({
        id,
        label: SOURCES[id].label,
      }));
    },
  };
  window.__hackernewsTranslate = api;
  return api;
}

install();

export default {
  SOURCES,
  SEP,
  DEFAULT_SOURCE,
  DEFAULT_LANG,
  getSourceId,
  setSourceId,
  getTargetLang,
  setTargetLang,
  isEnabled,
  setEnabled,
  translateTexts,
  translateText,
  clearCache,
  sourceList() {
    return Object.keys(SOURCES).map((id) => ({
      id,
      label: SOURCES[id].label,
    }));
  },
};
