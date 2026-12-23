/* ============================================================
   api.js — 行情数据层（主：东方财富；备用：腾讯，见 tencent-source.js）
   浏览器直连东财；本地 Node 服务提供受限同源转发兜底
   静态托管环境仍可在 fetch 失败时降级到 JSONP
   东财生产接口整体不可用时（连接被重置 / 5xx），自动降级到腾讯行情源
   ============================================================ */

import {
  fetchTencentSnapshot, fetchTencentBoards, fetchTencentBoardConstituents,
  fetchTencentQuotes, fetchTencentIndexes, fetchTencentKline, fetchTencentIndexKline,
  fetchTencentMinute, fetchTencentServerClock, enrichTencentMembership,
  parseTencentKlineRows, TENCENT_CONCURRENCY, clearTencentCache,
} from './tencent-source.js';
import { relayCandidates } from './relay.js';

export { enrichTencentMembership, parseTencentKlineRows, TENCENT_CONCURRENCY, clearTencentCache };

const HOST_PUSH = 'https://push2test.eastmoney.com';
/*
 * 用于因子计算的日 K 必须走 push2his 系，不能用 push2test！
 * 【实测 2026-10-26】push2test 的 kline 数据窗口被截断：lmt=250 时
 *   1.600519 只回 116 根（首根固定 2026-02-27）、1.688648 只回 73 根、
 *   1.601607 只回 99 根，且中间有 28~57 天的大段缺口（lmt/beg/fqt 全改也无效）。
 *   用它算 MA60 / 60 日回撤 / 20 日动量会严重失真。
 * push2his 系同参数稳定返回完整 250 根、日期连续（唯一缺口是春节休市 11 天）。
 */
const HOST_HIS  = 'https://push2his.eastmoney.com';
const HOST_EX   = 'https://push2ex.eastmoney.com';

/* 统一查询参数：fltt=2 是必须的，否则数值会被放大 100 倍 */
const BASE = 'fltt=2&invt=2';

/* ---------------- 主机故障转移 ---------------- */

/**
 * 可互换的 clist 行情镜像。
 * 全市场快照必须使用 PRODUCTION_MIRRORS；push2test 的证券清单包含测试代码和错误映射。
 * push2test 仍可供其它不参与全市场计算的列表接口故障转移使用。
 *
 * 【刻意排除 push2delay.eastmoney.com】它是延迟行情源，用于实盘交易会给出错误价格，
 * 宁可失败也不能用延迟数据下单。
 */
const PUSH_MIRRORS = [
  'push2test.eastmoney.com',
  'push2.eastmoney.com',
  '8.push2.eastmoney.com',
  '1.push2.eastmoney.com',
  '2.push2.eastmoney.com',
  '4.push2.eastmoney.com',
  '5.push2.eastmoney.com',
];
const PRODUCTION_MIRRORS = PUSH_MIRRORS.filter((host) => host !== 'push2test.eastmoney.com');
const HOST_QUOTE = 'https://push2.eastmoney.com';
const HOST_INDEX = HOST_QUOTE;

/**
 * push2his 系（日 K）镜像。
 *
 * 【实测依据 2026-10-26，浏览器内 iPhone UA，30 只股票 × 每主机最多 2 次重试】
 *   push2his     ok=16/30 full=16  (成功者全部 ≥240 根，数据完整)
 *   3.push2his   ok=19/30 full=19
 *   1.push2his   ok=16/30 full=16
 *   6.push2his   ok=17/30 full=17
 * 单主机成功率约 55%，四主机轮转 + 每主机重试后综合成功率 ≈ 96%，足够冷启动使用。
 * 注意：这 4 个主机对 clist/ulist 全部失败；全市场清单必须走生产镜像池。
 * 不把 push2test 放进策略 K 线镜像池；详情图表可单独请求短窗口并做质量校验。
 */
const HIS_MIRRORS = [
  '3.push2his.eastmoney.com',
  '6.push2his.eastmoney.com',
  'push2his.eastmoney.com',
  '1.push2his.eastmoney.com',
];

/** 精确主机名集合，用于 rewriteHost 判定（不能用 includes('push2')，会误伤 push2ex） */
const PUSH_HOST_SET = new Set(PUSH_MIRRORS);
const HIS_HOST_SET = new Set(HIS_MIRRORS);

/**
 * 主机健康状态。
 *   score  : 0 起，成功 +1（上限 0），失败 -3（下限 -12）
 *   fails  : 连续失败次数
 *   lastOk : 最近一次成功的时间戳（0 = 从未成功）
 *   downAt : 进入冷却的时刻
 *
 * 【排序策略（关键）】必须优先「已知可用」的主机，而不是「从没试过」的主机。
 * 曾经的实现只按 score 排序，结果 push2test 抖动一次（score -3）后，
 * 从没试过的 push2（score 0）反而排到它前面，而 push2 实际已死 →
 * 每次请求都先撞死主机再回退，整个 App 启动极慢甚至失败。
 */
const hostHealth = new Map();
const HOST_COOLDOWN_MS = 20000;
const COOLDOWN_AFTER_FAILS = 2;

function hostState(h) {
  let s = hostHealth.get(h);
  if (!s) { s = { score: 0, fails: 0, lastOk: 0, downAt: 0 }; hostHealth.set(h, s); }
  return s;
}
function hostScore(h) {
  return hostState(h).score;
}
function isCooling(h) {
  const s = hostState(h);
  return s.downAt > 0 && Date.now() - s.downAt < HOST_COOLDOWN_MS;
}
function markHost(h, ok) {
  if (!h) return;
  const s = hostState(h);
  if (ok) {
    s.score = Math.min(0, s.score + 1);
    s.fails = 0;
    s.lastOk = Date.now();
    s.downAt = 0;
  } else {
    s.score = Math.max(-12, s.score - 3);
    s.fails += 1;
    if (s.fails >= COOLDOWN_AFTER_FAILS) s.downAt = Date.now();
  }
}

/**
 * 主机优先级：数字越小越优先。
 *   0 = 本次会话成功过（已知可用，最可信）
 *   1 = 从未试过（未知）
 *   2 = 试过但从未成功（多半不可用）
 *   3 = 冷却中（明确故障，排最后）
 */
function hostRank(h) {
  const s = hostState(h);
  if (isCooling(h)) return 3;
  if (s.lastOk > 0 && s.fails === 0) return 0;
  if (s.fails === 0) return 1;
  return 2;
}

/** 对外暴露主机健康快照，便于设置页显示网络诊断 */
export function hostHealthSnapshot() {
  const out = [];
  for (const [host, s] of hostHealth) {
    out.push({ host, score: s.score, cooling: isCooling(host) });
  }
  return out.sort((a, b) => b.score - a.score);
}

/* ---------------- 备用数据源（腾讯）降级状态 ---------------- */

/**
 * 东财生产行情不可用后进入冷却期：冷却期内直接走腾讯备用源，
 * 避免每次请求都先撞一轮必死的东财镜像（既慢又会加重上游限流）。
 * 冷却结束后重新优先尝试东财，成功即恢复正常。
 */
let eastmoneyDownUntil = 0;
let klineEmFails = 0;   // 连续「东财日 K 全镜像失败」计数，达到阈值即整体降级
const EASTMONEY_DOWN_MS = 3 * 60 * 1000;
/**
 * 东财冷却截止时间持久化到 localStorage：
 * 刷新页面 / 重新打开时若仍在冷却期内，直接走腾讯备用源，
 * 免去每次冷启动都先撞一轮必死的东财镜像（每次浪费约 5–10 秒）。
 * 冷却到期后照常重新探测东财，恢复主源不受影响。
 */
const EM_DOWN_KEY = 'sa_em_down_until';
function readEmDownUntil() {
  try {
    if (typeof localStorage === 'undefined') return 0;
    const v = Number(localStorage.getItem(EM_DOWN_KEY) || 0);
    const now = Date.now();
    return Number.isFinite(v) && v > now && v - now <= EASTMONEY_DOWN_MS + 5000 ? v : 0;
  } catch (e) {
    return 0;
  }
}
function writeEmDownUntil(v) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (v > 0) localStorage.setItem(EM_DOWN_KEY, String(v));
    else localStorage.removeItem(EM_DOWN_KEY);
  } catch (e) { /* 隐私模式等场景忽略 */ }
}
eastmoneyDownUntil = readEmDownUntil();

function emUsable() {
  return Date.now() >= eastmoneyDownUntil;
}
function markEmDown() {
  eastmoneyDownUntil = Date.now() + EASTMONEY_DOWN_MS;
  writeEmDownUntil(eastmoneyDownUntil);
}
function markEmUp() {
  eastmoneyDownUntil = 0;
  writeEmDownUntil(0);
}

/** 仅「网络/HTTP 层失败」才降级；数据不完整等业务性拒绝保持原样报错 */
function shouldFallbackToTencent(error) {
  if (!error) return true;
  if (error instanceof ApiError && (error.attempts || 0) > 0) return true;
  return /Failed to fetch|NetworkError|请求超时|HTTP \d{3}|other side closed|ECONNRESET|ECONNREFUSED/i
    .test(String(error && error.message || ''));
}

/** 测试用：重置降级状态 */
export function resetSourceState() {
  eastmoneyDownUntil = 0;
  klineEmFails = 0;
  writeEmDownUntil(0);
}

/** 当前生效的行情源：'eastmoney' | 'tencent' */
export function activeDataSource() {
  return emUsable() ? 'eastmoney' : 'tencent';
}

/**
 * 把 URL 中的东财主机名替换为第 n 个候选镜像。
 * 排序规则：健康分高的优先，冷却中的主机排到最后。
 *
 * 【重要】必须用「精确主机名」判断而不是 includes('push2')：
 *   push2ex.eastmoney.com（涨跌停池）与 push2/push2his 是不同服务，
 *   互相替换会因 CORS/路径不存在而失败，进而污染健康分。
 * @param {string} url
 * @param {number} n 轮转序号
 */
export function rewriteHost(url, n = 0, mirrorPool = null) {
  const host = hostOf(url);
  if (!host) return url;

  let mirrors = null;
  if (PUSH_HOST_SET.has(host)) {
    // 日K 走 HIS 镜像池（push2his 系），其余走 PUSH 镜像池
    mirrors = mirrorPool || (url.includes('/kline/') ? HIS_MIRRORS : PUSH_MIRRORS);
  } else if (HIS_HOST_SET.has(host)) {
    mirrors = mirrorPool || HIS_MIRRORS;
  } else {
    return url;                       // push2ex 等其它服务保持原样
  }

  const ordered = [...new Set(mirrors)].sort((a, b) => {
    const ra = hostRank(a);
    const rb = hostRank(b);
    if (ra !== rb) return ra - rb;              // 已知可用 > 未知 > 已知失败 > 冷却
    return hostScore(b) - hostScore(a);         // 同档内健康分高的优先
  });
  const target = ordered[n % ordered.length];
  if (!target || target === host) return url;
  return url.replace(host, target);
}

/** 从 URL 里取出东财主机名 */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (e) {
    return '';
  }
}

/* 全市场范围：沪主板 + 深主板 + 创业板 + 科创板 */
export const FS_ALL = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23';
export const FS_CONCEPT = 'm:90+t:3';
export const FS_INDUSTRY = 'm:90+t:2';

/* 快照字段集 */
export const F_SNAP_FULL =
  'f2,f3,f5,f6,f8,f9,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23,f62,f100,f103';
export const F_SNAP_LITE = 'f2,f3,f5,f6,f8,f12,f14,f15,f16,f17,f18,f20';
export const F_SNAP_MIN  = 'f2,f3,f5,f6,f8,f12,f14';
export const F_BOARD =
  'f2,f3,f12,f14,f62,f104,f105,f109,f160';

/* K 线字段：注意顺序是 开/收/高/低，不是 开/高/低/收 */
export const F_KLINE = 'f51,f52,f53,f54,f55,f56,f57';

const DEFAULT_TIMEOUT = 12000;
/**
 * 默认重试次数。实测：单主机在路由劣化时 3 次重试全失败，但换主机后 100% 成功，
 * 因此这里保证「至少覆盖 3 个不同镜像」。
 */
const DEFAULT_RETRY = 3;

/* ---------------- 基础工具 ---------------- */

export class ApiError extends Error {
  constructor(msg, url, details = {}) {
    super(msg);
    this.name = 'ApiError';
    this.url = url;
    this.attempts = details.attempts || 0;
    this.fallbackAttempted = details.fallbackAttempted === true;
    this.cause = details.cause;
    this.host = details.host || hostOf(url);
  }
}

function mergeAttemptErrors(previous, current) {
  return new ApiError(current.message || '请求失败', current.url, {
    attempts: (previous.attempts || 0) + (current.attempts || 0),
    fallbackAttempted: previous.fallbackAttempted || current.fallbackAttempted,
    cause: current,
    host: current.host,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带超时 + 重试 + 主机故障转移 + JSONP 兜底的 GET JSON */
export async function getJSON(url, opts = {}) {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  const retry = opts.retry ?? DEFAULT_RETRY;
  const rotate = opts.rotate !== false;      // 是否启用镜像轮转
  // Freeze mirror order before requests mutate host health; otherwise retries can revisit one host.
  const tryUrls = Array.from({ length: retry + 1 }, (_, attempt) =>
    rotate ? rewriteHost(url, attempt, opts.mirrorPool) : url,
  );
  let lastErr = null;
  let requests = 0;
  let fallbackAttempted = false;
  let lastTryUrl = url;

  for (let attempt = 0; attempt <= retry; attempt++) {
    const tryUrl = tryUrls[attempt];
    lastTryUrl = tryUrl;
    requests++;
    try {
      const data = await fetchJSON(tryUrl, timeout);
      markHost(hostOf(tryUrl), true);
      return data;
    } catch (e) {
      markHost(hostOf(tryUrl), false);
      lastErr = e;
      // Fetch 网络失败时仅额外尝试本地转发/远程转发/JSONP，不占用镜像重试预算。
      if (attempt === 0 && isNetworkError(e)) {
        fallbackAttempted = true;
        const relayUrls = await eastmoneyRelayURLs(tryUrl);
        for (const proxyUrl of relayUrls) {
          try {
            const data = await fetchJSON(proxyUrl, timeout);
            markHost(hostOf(tryUrl), true);
            return data;
          } catch (proxyError) {
            lastErr = proxyError;
          }
        }
        if (opts.jsonp !== false) {
          try {
            const data = await jsonpJSON(tryUrl, timeout);
            markHost(hostOf(tryUrl), true);
            return data;
          } catch (e2) {
            markHost(hostOf(tryUrl), false);
            lastErr = e;
          }
        }
      }
      // 退避：路由劣化需要秒级恢复，指数退避比固定 220ms 更有效
      if (attempt < retry) await sleep(Math.min(1500, 200 * Math.pow(2, attempt)));
    }
  }
  const message = lastErr && lastErr.message ? lastErr.message : '请求失败';
  throw new ApiError(message, lastTryUrl, {
    attempts: requests,
    fallbackAttempted,
    cause: lastErr,
  });
}

/** 判断是否属于网络层错误（可尝试 JSONP 兜底） */
function isNetworkError(e) {
  if (!e) return false;
  const msg = String(e.message || e.name || '');
  return /Failed to fetch|NetworkError|load failed|other side closed|ECONNRESET|ECONNREFUSED|UND_ERR/i.test(msg);
}

/** 东财行情上游允许转发的地址（须 https 且为东财域名） */
function isEastmoneyUpstream(target) {
  return target.protocol === 'https:' && target.hostname.endsWith('.eastmoney.com');
}

/** 东财请求失败时可用的转发地址（本地同源 / 远程转发，按优先级） */
async function eastmoneyRelayURLs(url) {
  let target;
  try { target = new URL(url); } catch (error) { return []; }
  try { return await relayCandidates(target, isEastmoneyUpstream); } catch (error) { return []; }
}

async function fetchJSON(url, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      credentials: 'omit',
      mode: 'cors',
      cache: 'no-store',
    });
    if (!res.ok) throw new ApiError('HTTP ' + res.status, url);
    const text = await res.text();
    return parseMaybeJSONP(text);
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ApiError('请求超时', url);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 东财部分接口即使没传 cb 也可能返回 JSONP 包装，这里统一解包 */
function parseMaybeJSONP(text) {
  const s = text.trim();
  if (s.startsWith('{') || s.startsWith('[')) return JSON.parse(s);
  const m = s.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
  if (m) return JSON.parse(m[1]);
  throw new ApiError('响应不是合法 JSON', '');
}

let jsonpSeq = 0;
/** JSONP 兜底通道：用 <script> 标签绕过 fetch 限制 */
export function jsonpJSON(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const cb = '__em_cb_' + Date.now() + '_' + (++jsonpSeq);
    const sep = url.includes('?') ? '&' : '?';
    const full = url + sep + 'cb=' + cb;
    const script = document.createElement('script');
    let done = false;

    const cleanup = () => {
      done = true;
      clearTimeout(timer);
      try { delete window[cb]; } catch (e) { window[cb] = undefined; }
      script.remove();
    };
    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      reject(new ApiError('JSONP 超时', url));
    }, timeout);

    window[cb] = (data) => {
      if (done) return;
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      if (done) return;
      cleanup();
      reject(new ApiError('JSONP 加载失败', url));
    };
    script.src = full;
    document.head.appendChild(script);
  });
}

/**
 * 并发池：按 limit 并发执行 tasks（函数数组），返回结果数组。
 * 失败的 task 结果为 null，不中断整体。
 */
export async function pool(tasks, limit = 6) {
  const results = new Array(tasks.length);
  let next = 0;

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      try {
        results[i] = await tasks[i]();
      } catch (e) {
        results[i] = null;
      }
    }
  }

  const n = Math.max(1, Math.min(limit, tasks.length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

/** 简单进度回调包装 */
export function withProgress(tasks, limit, onProgress) {
  let done = 0;
  const total = tasks.length;
  const wrapped = tasks.map((t) => async () => {
    try {
      return await t();
    } finally {
      done++;
      if (onProgress) {
        try { onProgress(done, total); } catch (e) { /* ignore */ }
      }
    }
  });
  return pool(wrapped, limit);
}

/* ---------------- 分页抓取 ---------------- */

/**
 * 抓取 clist 列表（单页硬上限 100，必须分页）。
 * @param {string} fs   板块范围
 * @param {string} fields 字段串
 * @param {object} opt  { pages, limit, onPage, pageSize, sortField, mirrorPool }
 * @returns {Promise<Array>}
 */
export async function fetchList(fs, fields, opt = {}) {
  const pageSize = Math.min(100, opt.pageSize || 100);
  const limit = opt.limit || 6;
  const sortField = opt.sortField || 'f3';

  const firstUrl =
    `${HOST_PUSH}/api/qt/clist/get?pn=1&pz=${pageSize}&po=1&np=1&${BASE}` +
    `&fid=${sortField}&fs=${encodeURIComponent(fs)}&fields=${fields}`;

  let first;
  try {
    first = await getJSON(firstUrl, {
      timeout: opt.timeout || 12000,
      retry: opt.retry,
      mirrorPool: opt.mirrorPool,
    });
  } catch (error) {
    if (opt.retry !== undefined) throw error;
    await sleep(500);
    try {
      first = await getJSON(firstUrl, {
        timeout: opt.timeout || 12000,
        retry: DEFAULT_RETRY + 1,
        mirrorPool: opt.mirrorPool,
      });
    } catch (retryError) {
      throw mergeAttemptErrors(error, retryError);
    }
  }
  const data = first && first.data;
  if (!data) return [];
  // 有时 data.diff 是对象（key 为序号），统一转数组
  const firstRows = Array.isArray(data.diff)
    ? data.diff
    : data.diff && typeof data.diff === 'object'
      ? Object.values(data.diff)
      : [];
  const total = Number(data.total) || firstRows.length;
  const pages = opt.pages || Math.ceil(total / pageSize);
  const out = [...firstRows];

  const pageUrls = [];
  const makePageTask = (url, retry) => async () => {
    try {
      const j = await getJSON(url, {
        timeout: opt.timeout || 12000,
        retry,
        mirrorPool: opt.mirrorPool,
      });
      const d = j && j.data;
      if (!d) throw new ApiError('分页响应无数据', url);
      if (Array.isArray(d.diff)) return { rows: d.diff };
      if (d.diff && typeof d.diff === 'object') return { rows: Object.values(d.diff) };
      throw new ApiError('分页响应格式无效', url);
    } catch (error) {
      return { error };
    }
  };
  const tasks = [];
  for (let p = 2; p <= pages; p++) {
    const url =
      `${HOST_PUSH}/api/qt/clist/get?pn=${p}&pz=${pageSize}&po=1&np=1&${BASE}` +
      `&fid=${sortField}&fs=${encodeURIComponent(fs)}&fields=${fields}`;
    pageUrls.push(url);
    tasks.push(makePageTask(url, opt.retry));
  }

  let donePages = 1;
  const rs = tasks.length
    ? await withProgress(tasks, limit, (d) => {
      donePages = 1 + d;
      if (opt.onPage) {
        try { opt.onPage(donePages, pages, out.length); } catch (e) { /* ignore */ }
      }
    })
    : [];

  let failedPages = rs
    .map((r, i) => r && Array.isArray(r.rows) ? null : { page: i + 2, error: r && r.error })
    .filter(Boolean);
  if (failedPages.length && opt.retry === undefined) {
    await sleep(500);
    const retryBudget = DEFAULT_RETRY + 1;
    const retried = await withProgress(
      failedPages.map((x) => makePageTask(pageUrls[x.page - 2], retryBudget)),
      Math.min(limit, 2),
    );
    for (let i = 0; i < failedPages.length; i++) {
      const pageIndex = failedPages[i].page - 2;
      const previous = rs[pageIndex] && rs[pageIndex].error;
      const current = retried[i];
      if (current && !Array.isArray(current.rows) && previous && current.error) {
        current.error = mergeAttemptErrors(previous, current.error);
      }
      rs[pageIndex] = current;
    }
    failedPages = rs
      .map((r, i) => r && Array.isArray(r.rows) ? null : { page: i + 2, error: r && r.error })
      .filter(Boolean);
  }
  if (failedPages.length) {
    const requestErrors = failedPages.map((x) => x.error).filter(Boolean);
    const attempts = requestErrors.reduce((max, e) => Math.max(max, e.attempts || 0), 0);
    const failedRequest = requestErrors
      .filter((e) => e.url)
      .sort((a, b) => (b.attempts || 0) - (a.attempts || 0))[0] || null;
    throw new ApiError(
      `行情分页不完整：第 ${failedPages.map((x) => x.page).join('、')} 页请求失败，共 ${pages} 页`,
      failedRequest ? failedRequest.url : firstUrl,
      {
        attempts,
        fallbackAttempted: requestErrors.some((e) => e.fallbackAttempted),
        cause: failedRequest,
      },
    );
  }
  for (const r of rs) out.push(...r.rows);

  // 去重（分页边界可能重复）
  const seen = new Set();
  const uniq = [];
  for (const x of out) {
    const code = x && x.f12;
    if (!code || seen.has(code)) continue;
    seen.add(code);
    uniq.push(x);
  }
  if (opt.requireComplete && uniq.length !== total) {
    throw new ApiError(
      `行情分页不完整：预期 ${total} 条，实际 ${uniq.length} 条`,
      firstUrl,
    );
  }
  return uniq;
}

/** 当前是否处于东财可用状态（供 engine 判断能否走腾讯备用源并行快路径） */
export function isEastmoneyUsable() {
  return emUsable();
}

/**
 * 东财可达性快速探测：单次轻量请求（3 秒超时、不重试、不走转发/JSONP）。
 * 冷却期结束后先用它确认东财这条线通不通，不通立刻降级腾讯；
 * 避免网络不通时每次冷启动都要白等一轮 12 秒级超时 + 多次重试（实测约 10 秒）。
 */
async function probeEastmoney() {
  try {
    const url = `${HOST_PUSH}/api/qt/ulist.np/get?${BASE}&secids=1.000001&fields=f2,f3,f12,f14`;
    const j = await fetchJSON(rewriteHost(url, 0, PRODUCTION_MIRRORS), 3000);
    return !!(j && j.data);
  } catch (e) {
    return false;
  }
}

/**
 * 全市场快照（对外入口）。
 * 优先东财生产镜像；东财整体不可达时自动降级到腾讯备用源，
 * 数据不完整等业务性拒绝（非网络故障）仍然直接报错。
 */
export async function fetchSnapshot(opt = {}) {
  const txOpt = { ...opt, limit: Math.max(opt.limit || 0, TENCENT_CONCURRENCY) };
  if (!emUsable()) return fetchTencentSnapshot(txOpt);
  if (!(await probeEastmoney())) {
    markEmDown();
    return fetchTencentSnapshot(txOpt);
  }
  try {
    const rows = await fetchSnapshotEastmoney(opt);
    markEmUp();
    return rows;
  } catch (error) {
    if (!shouldFallbackToTencent(error)) throw error;
    markEmDown();
    try {
      return await fetchTencentSnapshot(txOpt);
    } catch (txError) {
      throw new ApiError(
        `东财与备用行情源（腾讯）均不可用：${txError && txError.message ? txError.message : txError}`,
        error.url,
        { attempts: error.attempts, fallbackAttempted: true, cause: txError, host: error.host },
      );
    }
  }
}

/** 东财全市场快照；test 清单的实时字段必须由生产行情镜像覆盖后才能参与计算。 */
async function fetchSnapshotEastmoney(opt = {}) {
  const fields = opt.fields || F_SNAP_FULL;
  const rows = await fetchList(FS_ALL, fields, {
    limit: opt.limit || 6,
    onPage: opt.onPage,
    timeout: opt.timeout,
    sortField: 'f12',
    requireComplete: true,
    mirrorPool: PRODUCTION_MIRRORS,
  });
  if (!rows.length) return rows;

  const quoteCandidates = rows.filter((row) =>
    typeof row.f2 === 'number' && Number.isFinite(row.f2) && row.f2 > 0 &&
    typeof row.f3 === 'number' && Number.isFinite(row.f3),
  );
  if (!quoteCandidates.length) {
    throw new ApiError('生产行情清单中没有可用的价格和涨跌幅', `${HOST_QUOTE}/api/qt/clist/get`);
  }

  const quotes = await fetchQuotes(quoteCandidates.map((row) => row.f12), fields, {
    limit: opt.limit || 6,
    onProgress: opt.onQuoteProgress,
  });
  const quoteByCode = new Map(quotes.map((quote) => [String(quote.f12), quote]));
  const missing = quoteCandidates.filter((row) => !quoteByCode.has(String(row.f12)));
  if (missing.length) {
    throw new ApiError(
      `生产行情报价不完整：已校准 ${quoteByCode.size}/${quoteCandidates.length} 只有效行情，缺少 ${missing.length} 只；已拒绝使用不完整数据`,
      `${HOST_QUOTE}/api/qt/ulist.np/get`,
    );
  }
  return quoteCandidates.map((row) => ({ ...row, ...quoteByCode.get(String(row.f12)) }));
}

/** 板块列表（概念 + 行业合并）；东财不可用时降级到腾讯板块 */
export async function fetchBoards(opt = {}) {
  const txOpt = { ...opt, limit: Math.max(opt.limit || 0, TENCENT_CONCURRENCY) };
  // opt.source === 'tencent'：调用方（loadAll）已确定快照来自备用源，强制同源，
  // 不再看全局 emUsable() 状态——否则中途若有其他请求把东财标记为可用，
  // 板块会走东财 BK 代码，与腾讯快照行（无 f100/f103）混源，主线匹配 0 只、候选全空。
  if (opt.source === 'tencent' || !emUsable()) return fetchTencentBoards(txOpt);
  try {
    const boards = await fetchBoardsEastmoney(opt);
    markEmUp();
    return boards;
  } catch (error) {
    if (!shouldFallbackToTencent(error)) throw error;
    markEmDown();
    try {
      return await fetchTencentBoards(txOpt);
    } catch (txError) {
      throw new ApiError(
        `东财与备用行情源（腾讯）均不可用：${txError && txError.message ? txError.message : txError}`,
        error.url,
        { attempts: error.attempts, fallbackAttempted: true, cause: txError, host: error.host },
      );
    }
  }
}

async function fetchBoardsEastmoney(opt = {}) {
  const limit = opt.limit || 6;
  const [concepts, industries] = await Promise.all([
    fetchList(FS_CONCEPT, F_BOARD, { limit, onPage: opt.onPage }),
    fetchList(FS_INDUSTRY, F_BOARD, { limit, onPage: opt.onPage }),
  ]);
  const tag = (arr, type) => arr.map((b) => ({ ...b, _type: type }));
  return [...tag(concepts, 'concept'), ...tag(industries, 'industry')];
}

/** 按板块代码获取其成分股，首屏即按换手率降序排序。BK 开头走东财，pt 开头走腾讯备用源。 */
export function fetchBoardConstituents(boardCode, opt = {}) {
  const code = String(boardCode || '').trim();
  if (/^pt[0-9A-Za-z]+$/.test(code)) return fetchTencentBoardConstituents(code, opt);
  if (!/^BK\d{4,6}$/.test(code)) throw new TypeError('无效板块代码');
  return fetchList(`b:${code}`, opt.fields || F_SNAP_LITE, {
    pages: 1,
    pageSize: 100,
    limit: opt.limit || 1,
    timeout: opt.timeout,
    retry: opt.retry,
    sortField: 'f8',
  });
}

/* ---------------- 批量行情（ulist） ---------------- */

const ULIST_MAX = 100;

/** secid 前缀：沪市(6/9 开头)=1.，深市(0/3 开头)=0. */
export function secidOf(code) {
  const c = String(code);
  if (c.startsWith('6') || c.startsWith('9') || c.startsWith('5')) return '1.' + c;
  return '0.' + c;
}

/**
 * 批量拉取行情（单次最多 100 个 secid，自动分批）
 * @param {string[]} codes 6 位代码
 * @param {string} fields
 * @param {object} opt { limit, onProgress, retryRounds }
 */
export async function fetchQuotes(codes, fields = F_SNAP_LITE, opt = {}) {
  const list = Array.from(new Set(codes.map(String)));
  if (!list.length) return [];

  if (!emUsable()) {
    const txMap = await fetchTencentQuotes(list, fields, { limit: Math.max(opt.limit || 0, TENCENT_CONCURRENCY) });
    return list.filter((code) => txMap.has(code)).map((code) => txMap.get(code));
  }

  const quoteByCode = new Map();
  let pending = list;
  const maxRounds = Math.max(1, Math.min(4, opt.retryRounds || 3));

  for (let round = 0; round < maxRounds && pending.length; round++) {
    const chunks = [];
    for (let i = 0; i < pending.length; i += ULIST_MAX) {
      chunks.push(pending.slice(i, i + ULIST_MAX));
    }

    const tasks = chunks.map((chunk) => async () => {
      const secids = chunk.map(secidOf).join(',');
      const url = `${HOST_QUOTE}/api/qt/ulist.np/get?${BASE}&secids=${secids}&fields=${fields}`;
      const j = await getJSON(url, { timeout: 10000, mirrorPool: PRODUCTION_MIRRORS });
      const d = j && j.data;
      if (!d || !d.diff) return [];
      return Array.isArray(d.diff) ? d.diff : Object.values(d.diff);
    });

    const rs = await withProgress(tasks, opt.limit || 5, (done, total) => {
      if (opt.onProgress) opt.onProgress(done, total, round + 1, maxRounds);
    });
    for (let i = 0; i < rs.length; i++) {
      if (!Array.isArray(rs[i])) continue;
      const requested = new Set(chunks[i]);
      for (const quote of rs[i]) {
        const code = String(quote && quote.f12 || '');
        if (requested.has(code)) quoteByCode.set(code, quote);
      }
    }
    pending = pending.filter((code) => !quoteByCode.has(code));
  }

  // 东财多轮补拉后仍有缺口（接口整体不可达 / 限流）→ 用腾讯 qt.gtimg 补齐
  if (pending.length) {
    try {
      const txMap = await fetchTencentQuotes(pending, fields, { limit: Math.max(opt.limit || 0, TENCENT_CONCURRENCY) });
      for (const code of pending) {
        const row = txMap.get(code);
        if (row) quoteByCode.set(code, row);
      }
    } catch (e) { /* 备用源也失败时按原样返回已有结果 */ }
  }

  return list.filter((code) => quoteByCode.has(code)).map((code) => quoteByCode.get(code));
}

/** 指数行情 */
export async function fetchIndexes() {
  if (!emUsable()) return fetchTencentIndexes();
  try {
    const secids = '1.000001,0.399001,0.399006,1.000688,0.399905';
    const url = `${HOST_INDEX}/api/qt/ulist.np/get?${BASE}&secids=${secids}` +
      `&fields=f2,f3,f4,f12,f14,f15,f16,f17,f18`;
    const j = await getJSON(url, { timeout: 8000, mirrorPool: PRODUCTION_MIRRORS });
    const d = j && j.data;
    if (!d || !d.diff) return [];
    markEmUp();
    return Array.isArray(d.diff) ? d.diff : Object.values(d.diff);
  } catch (error) {
    if (!shouldFallbackToTencent(error)) throw error;
    markEmDown();
    try {
      return await fetchTencentIndexes();
    } catch (txError) {
      throw new ApiError(
        `东财与备用行情源（腾讯）均不可用：${txError && txError.message ? txError.message : txError}`,
        error.url,
        { attempts: error.attempts, fallbackAttempted: true, cause: txError, host: error.host },
      );
    }
  }
}

/* ---------------- K 线 ---------------- */

/**
 * 拉单只日 K。
 * 手机 UA 下必须同时给 lmt 和 end=20500101 才返回数据（已实测）。
 * @returns {Promise<{dates:number[], open:number[], close:number[], high:number[], low:number[], vol:number[], amt:number[]}>}
 */
export async function fetchKline(code, lmt = 120, opt = {}) {
  if (!emUsable()) {
    const arr = await fetchTencentKline(code, lmt, opt);
    const kl = parseKlines(parseTencentKlineRows(arr));
    if (!kl.n) throw new ApiError('备用日 K 无数据', 'tencent:newfqkline');
    return kl;
  }
  const secid = secidOf(code);
  const url = dailyKlineUrl(HOST_HIS, secid, lmt);
  let emError = null;
  try {
    const j = await getJSON(url, {
      timeout: opt.timeout || 12000,
      retry: opt.retry ?? 4,
      jsonp: opt.jsonp,
    });
    const d = j && j.data;
    if (!d || !Array.isArray(d.klines) || !d.klines.length) {
      throw new ApiError('无 K 线数据', url);
    }
    klineEmFails = 0;
    return parseKlines(d.klines);
  } catch (error) {
    emError = error;
    if (error instanceof ApiError && (error.attempts || 0) > 0) {
      klineEmFails++;
      if (klineEmFails >= 4) markEmDown();
    }
  }
  // 东财日 K 失败 → 腾讯前复权日 K 兜底（同口径：开收高低、手、元）
  try {
    const arr = await fetchTencentKline(code, lmt, opt);
    const kl = parseKlines(parseTencentKlineRows(arr));
    if (!kl.n) throw new Error('腾讯日 K 为空');
    return kl;
  } catch (txError) {
    throw emError || txError;
  }
}

/**
 * 详情图表专用日 K：push2his 不可用或数据有缺口时，尝试质量校验通过的短周期备用数据。
 * 备用数据只供画图，不进入策略因子和推荐计算。
 */
export async function fetchKlineForDisplay(code, lmt = 60, opt = {}) {
  const secid = secidOf(code);
  const limit = Math.min(60, Math.max(1, Math.floor(Number(lmt)) || 60));
  const primaryUrl = dailyKlineUrl(HOST_HIS, secid, limit);
  let primaryError;

  try {
    const kl = await fetchKline(code, limit, opt);
    const quality = klineDisplayQuality(kl);
    if (!quality.ok) throw new ApiError(`日 K 质量检查未通过：${quality.reason}`, primaryUrl);
    return kl;
  } catch (error) {
    primaryError = error;
  }

  const fallbackUrl = dailyKlineUrl(HOST_PUSH, secid, limit);
  try {
    const j = await getJSON(fallbackUrl, {
      timeout: opt.timeout || 12000,
      retry: opt.fallbackRetry ?? 1,
      jsonp: opt.jsonp,
      rotate: false,
    });
    const d = j && j.data;
    if (!d || !Array.isArray(d.klines) || !d.klines.length) {
      throw new ApiError('无备用日 K 数据', fallbackUrl);
    }
    const kl = parseKlines(d.klines);
    const quality = klineDisplayQuality(kl);
    if (!quality.ok) {
      throw new ApiError(`备用日 K 质量检查未通过：${quality.reason}`, fallbackUrl);
    }
    return kl;
  } catch (fallbackError) {
    throw mergeAttemptErrors(primaryError, fallbackError);
  }
}

function dailyKlineUrl(host, secid, lmt) {
  return `${host}/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1` +
    `&lmt=${lmt}&end=20500101&fields1=f1,f2&fields2=${F_KLINE}`;
}

/** 拉取最近交易日的 1 分钟 K 线，用于股票详情里的盘中分时图。 */
export async function fetchMinuteKline(code, opt = {}) {
  if (!emUsable()) return fetchTencentMinute(code, opt);
  const secid = secidOf(code);
  const url =
    `${HOST_HIS}/api/qt/stock/kline/get?secid=${secid}&klt=1&fqt=1` +
    `&lmt=240&end=20500101&fields1=f1,f2&fields2=${F_KLINE}`;
  let emError = null;
  try {
    const j = await getJSON(url, { timeout: opt.timeout || 8000, retry: opt.retry ?? 1 });
    const d = j && j.data;
    if (!d || !Array.isArray(d.klines) || !d.klines.length) {
      throw new ApiError('无分钟 K 线数据', url);
    }
    return parseKlines(d.klines);
  } catch (error) {
    emError = error;
  }
  try {
    return await fetchTencentMinute(code, opt);
  } catch (txError) {
    throw emError || txError;
  }
}

/**
 * 批量拉 K 线（并发池 + 多轮补拉）。
 *
 * 【为什么要多轮】东财 K 线主机的成功率随路由状态波动很大：
 * 实测同一批 60 只在 10 分钟内出现过 60/60、43/60 两种结果。
 * 单轮「每只 5 次尝试」在路由劣化时仍会漏掉三成，而漏掉的股票会直接
 * 退出推荐池（因子算不出来）。因此失败的在稍等后整批重来一轮，
 * 第二轮给更多重试预算，综合成功率从 ~72% 提升到 ~98%。
 *
 * 进度回调始终以 codes.length 为分母、累计已完成数为分子，保证单调递增。
 */
export async function fetchKlines(codes, lmt = 120, opt = {}) {
  const map = new Map();
  // 东财路径维持 6 并发；已降级到腾讯（直连 web.ifzq / 经转发）时用更高的腾讯并发
  const limit = emUsable() ? (opt.limit || 6) : Math.max(opt.limit || 0, TENCENT_CONCURRENCY);
  const passes = opt.passes ?? 2;
  const total = codes.length;
  let done = 0;

  let todo = codes.map(String);
  for (let pass = 0; pass < passes && todo.length; pass++) {
    if (pass > 0) {
      // 给上游路由一点恢复时间（实测 RST 类故障常在一两秒内自愈）
      await sleep(300 + pass * 500);
      if (opt.onProgress) {
        try { opt.onProgress(done, total); } catch (e) { /* ignore */ }
      }
    }
    const retry = pass === 0 ? (opt.retry ?? 4) : 6;
    const base = done;
    const tasks = todo.map((code) => async () => {
      try {
        const k = await fetchKline(code, lmt, { ...opt, retry });
        map.set(code, k);
      } catch (e) {
        /* 本轮失败，下一轮再试 */
      }
    });
    await withProgress(tasks, limit, (d) => {
      done = base + d;
      if (opt.onProgress) {
        try { opt.onProgress(done, total); } catch (e) { /* ignore */ }
      }
    });
    todo = todo.filter((c) => !map.has(c));
  }
  return map;
}

/** 解析 K 线字符串数组 → 列式数组 */
export function parseKlines(klines) {
  const n = klines.length;
  const rows = klines.map((line, index) => {
    const p = line.split(',');
    return { index, date: p[0], fields: p };
  });
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.index - b.index);

  const dates = new Array(n);
  const open = new Float64Array(n);
  const close = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const vol = new Float64Array(n);
  const amt = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const p = rows[i].fields;
    dates[i] = p[0];
    open[i] = +p[1];
    close[i] = +p[2];
    high[i] = +p[3];
    low[i] = +p[4];
    vol[i] = +p[5];
    amt[i] = +p[6];
  }
  return { dates, open, close, high, low, vol, amt, n };
}

/**
 * 指数日 K（用于交易日历与大盘趋势）。
 *
 * 【为什么要单独写重试】指数只有一条序列，拉不到就整条「趋势/量能」维度失效
 * （大盘评分会退化成默认值）。实测 4 个 push2his 镜像单次成功率各约 55%，
 * 且偶发「连续两次整轮全失败」，所以这里给到 8 次尝试（两个完整轮转）。
 */
export async function fetchIndexKline(secid = '1.000001', lmt = 250, opt = {}) {
  if (!emUsable()) {
    const arr = await fetchTencentIndexKline(secid, lmt, opt);
    return parseKlines(parseTencentKlineRows(arr));
  }
  const url =
    `${HOST_HIS}/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1` +
    `&lmt=${lmt}&end=20500101&fields1=f1,f2&fields2=${F_KLINE}`;
  const tries = opt.tries ?? 3;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const j = await getJSON(url, { timeout: 12000, retry: 8 });
      const d = j && j.data;
      if (!d || !Array.isArray(d.klines) || !d.klines.length) {
        throw new ApiError('无指数 K 线', url);
      }
      markEmUp();
      return parseKlines(d.klines);
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(400 + i * 600);
    }
  }
  if (shouldFallbackToTencent(lastErr)) markEmDown();
  try {
    const arr = await fetchTencentIndexKline(secid, lmt, opt);
    const kl = parseKlines(parseTencentKlineRows(arr));
    if (!kl.n) throw new Error('腾讯指数日 K 为空');
    return kl;
  } catch (txError) {
    throw lastErr || txError;
  }
}

/**
 * 判断一根 K 线序列是否「数据残缺」。
 * 【为什么需要】东财部分镜像的 kline 窗口会缺 bar（实测 push2test 缺 28~57 天），
 * 缺 bar 会让 MA60 / 60 日回撤 / 20 日动量全部算错，且不会报错 —— 只能显式检测。
 * @param {object} kl parseKlines 的返回值
 * @returns {{ok:boolean, reason:string, n:number, maxGap:number}}
 */
export function klineQuality(kl) {
  const display = klineDisplayQuality(kl);
  if (!display.ok) return display;
  const { n, maxGap } = display;
  if (n < 100) return { ok: false, reason: `只有 ${n} 根`, n, maxGap };
  return display;
}

/** 判断日 K 是否适合绘图：允许新股历史较短，但拒绝乱序、缺字段和大空档。 */
export function klineDisplayQuality(kl) {
  if (!kl || !Number.isInteger(kl.n) || kl.n < 1) {
    return { ok: false, reason: '空数据', n: 0, maxGap: 0 };
  }
  const n = kl.n;
  const fields = ['dates', 'open', 'close', 'high', 'low', 'vol'];
  if (fields.some((key) => !kl[key] || kl[key].length < n)) {
    return { ok: false, reason: 'K 线字段长度不匹配', n, maxGap: 0 };
  }
  let maxGap = 0;
  for (let i = 0; i < n; i++) {
    const open = kl.open[i];
    const close = kl.close[i];
    const high = kl.high[i];
    const low = kl.low[i];
    if (![open, close, high, low].every(Number.isFinite)
      || high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
      return { ok: false, reason: '价格数据异常', n, maxGap };
    }
    if (i === 0) continue;
    const a = Date.parse(kl.dates[i - 1]);
    const b = Date.parse(kl.dates[i]);
    if (!isFinite(a) || !isFinite(b)) {
      return { ok: false, reason: '日期无效', n, maxGap };
    }
    const gap = Math.round((b - a) / 86400000);
    if (gap <= 0) {
      return {
        ok: false,
        reason: gap === 0 ? '日期重复' : '日期倒序',
        n,
        maxGap,
      };
    }
    if (gap > maxGap) maxGap = gap;
  }
  if (maxGap > 15) return { ok: false, reason: `有 ${maxGap} 天空档`, n, maxGap };
  return { ok: true, reason: '', n, maxGap };
}

/* ---------------- 涨跌停池 ---------------- */

const UT = '7eea3edcaed734bea9cbfc24409ed989';

/** YYYYMMDD（必须是当天，否则接口返回空） */
export function ymd(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${dd}`;
}

export async function fetchLimitPool(kind = 'up', dateStr = ymd()) {
  const topic = kind === 'up' ? 'wz.ztzt' : 'wz.dtzt';
  const api = kind === 'up' ? 'getTopicZTPool' : 'getTopicDTPool';
  const url =
    `${HOST_EX}/${api}?ut=${UT}&dpt=${topic}&Pageindex=0&pagesize=300` +
    `&sort=fbt%3Aasc&date=${dateStr}`;
  try {
    const j = await getJSON(url, { timeout: 8000, retry: 1, jsonp: false });
    const d = j && j.data;
    if (!d || !Array.isArray(d.pool)) return { total: 0, pool: [] };
    return { total: Number(d.tc) || d.pool.length, pool: d.pool };
  } catch (e) {
    return { total: 0, pool: [], error: e.message };
  }
}

/* ---------------- 服务端时间校准 ---------------- */

/**
 * 用上证分时接口的最新分钟作为「服务端时间」，
 * 避免手机本地时钟偏差导致尾盘模式误触发。
 * @returns {Promise<{hhmm:string, dateStr:string, ts:number}|null>}
 */
export async function fetchServerClock() {
  if (emUsable()) {
    const url =
      `${HOST_HIS}/api/qt/stock/trends2/get?secid=1.000001&ndays=1&iscr=0` +
      `&fields1=f1,f2,f3,f4&fields2=f51,f53,f56,f58`;
    try {
      const j = await getJSON(url, { timeout: 6000, retry: 1, jsonp: false });
      const tr = j && j.data && j.data.trends;
      if (Array.isArray(tr) && tr.length) {
        const last = tr[tr.length - 1].split(',')[0]; // "2026-10-26 14:55"
        const m = last.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})$/);
        if (m) return { dateStr: m[1], hhmm: `${m[2]}:${m[3]}`, ts: Date.now() };
      }
    } catch (e) { /* 降级到腾讯分时时间 */ }
  }
  try {
    return await fetchTencentServerClock();
  } catch (e) {
    return null;
  }
}
