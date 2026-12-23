/* ============================================================
   tencent-source.js — 腾讯行情备用数据源
   ------------------------------------------------------------
   当东方财富生产行情（push2 / push2his）不可用或被限流时，由 api.js
   自动降级到这里。所有函数返回与东财接口相同的 f 字段结构，
   上层（engine / universe / mainline / strategy）无需感知数据来源。

   端点约定（均已实测）：
     · 全市场/板块成分榜单  proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList
     · 板块涨跌与资金流      proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank
     · 个股/指数日 K、分时   proxy.finance.qq.com/ifzqgtimg/appstock/app/...
     · 实时快照补充（OHLC） qt.gtimg.cn/q=sh600519,...（GBK 编码，支持 CORS）

   浏览器直连 proxy.finance.qq.com 无 CORS 头，会被拒绝；此时自动改走
   本地 server.mjs 的同源转发 /__api/eastmoney?url=...（白名单见 server.mjs）。
   纯解析函数均为无副作用纯函数，可在 Node 中直接测试。
   ============================================================ */

import { relayCandidates } from './relay.js';

const RANK_BASE = 'https://proxy.finance.qq.com/cgi/cgi-bin/rank';
const STOCK_APP = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app';
const QT_BASE = 'https://qt.gtimg.cn';
/** 腾讯日 K 直连端点：带 Access-Control-Allow-Origin: *，浏览器可直接访问，无需经转发（比美国 VPS 转发快数倍）；
 *  必须用 newfqkline（10 字段，含成交额 r[8]），fqkline 只有 6 字段会丢成交额。 */
const KLINE_WEB = 'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get';

const DEFAULT_TIMEOUT = 12000;
/** 腾讯备用源的并发上限：转发经远程 VPS（单次 0.6–1.2s，HTTP/2 多路复用），并发 24 实测 96 请求 3.2–3.8s、零报错 */
export const TENCENT_CONCURRENCY = 24;
/** 板块成分短时缓存（避免主线 Top 板块被「归属回填」和「主线成分股」重复拉取） */
const BOARD_MEMBER_TTL = 60 * 1000;
const boardMemberCache = new Map();

/* ---------------- 基础工具 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 数值解析：空串 / null / undefined → NaN（不能用 Number('')=0） */
function num(v) {
  if (v === '' || v === null || v === undefined) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** 6 位代码 → 腾讯符号（sh/sz） */
export function tencentSym(code) {
  const c = String(code || '').trim();
  if (/^(sh|sz|bj)\d{6}$/i.test(c)) return c.toLowerCase();
  return /^(6|9|5)/.test(c) ? 'sh' + c : 'sz' + c;
}

/** 东财 secid（1.000001 / 0.399001）→ 腾讯符号（sh000001 / sz399001） */
export function symFromSecid(secid) {
  const [mkt, code] = String(secid || '').split('.');
  return (mkt === '1' ? 'sh' : 'sz') + code;
}

/** 腾讯备用源允许转发的上游主机（远程转发端同样按此白名单校验） */
function isTencentUpstream(target) {
  return target.hostname === 'proxy.finance.qq.com' || target.hostname === 'qt.gtimg.cn';
}

async function fetchBytes(url, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      credentials: 'omit',
      mode: 'cors',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.arrayBuffer();
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 先直连，失败再依次走本地同源转发 / 远程转发。
 * 特例：proxy.finance.qq.com 已知不带 CORS 头，浏览器直连必然失败（每次浪费 ~90ms 再走转发），
 * 因此配置了转发候选时直接走转发，直连只作为最后兜底；qt.gtimg.cn 支持 CORS，仍直连优先。
 */
async function fetchBytesWithRelay(url, timeout = DEFAULT_TIMEOUT) {
  let target = null;
  try { target = new URL(url); } catch (err) { /* 非法 URL 交给 fetch 抛错 */ }
  const relayFirst = !!(target && target.hostname === 'proxy.finance.qq.com');
  if (relayFirst) {
    const relays = await relayCandidates(target, isTencentUpstream);
    let lastRelayError = null;
    for (const relay of relays) {
      try {
        return await fetchBytes(relay, timeout);
      } catch (relayError) {
        lastRelayError = relayError;
      }
    }
    try {
      return await fetchBytes(url, timeout);
    } catch (directError) {
      throw lastRelayError || directError;
    }
  }
  try {
    return await fetchBytes(url, timeout);
  } catch (e) {
    if (!target) throw e;
    const relays = await relayCandidates(target, isTencentUpstream);
    let lastError = e;
    for (const relay of relays) {
      try {
        return await fetchBytes(relay, timeout);
      } catch (relayError) {
        lastError = relayError;
      }
    }
    throw lastError;
  }
}

async function fetchTextTencent(url, timeout = DEFAULT_TIMEOUT) {
  const buf = await fetchBytesWithRelay(url, timeout);
  return new TextDecoder('utf-8').decode(buf);
}

async function fetchGBKTextTencent(url, timeout = DEFAULT_TIMEOUT) {
  const buf = await fetchBytesWithRelay(url, timeout);
  return new TextDecoder('gbk').decode(buf);
}

/** 腾讯 JSON 接口（个别端点可能带 `var=` 前缀，统一剥离） */
async function fetchJSONTencent(url, timeout = DEFAULT_TIMEOUT) {
  const text = (await fetchTextTencent(url, timeout)).trim();
  if (text.startsWith('{')) return JSON.parse(text);
  const idx = text.indexOf('{');
  if (idx >= 0) return JSON.parse(text.slice(idx));
  throw new Error('腾讯接口响应不是合法 JSON');
}

/** 并发池：失败返回 null，不中断整体 */
async function pool(tasks, limit = TENCENT_CONCURRENCY) {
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

/* ---------------- URL 构造 ---------------- */

function rankListUrl(boardCode, offset, count) {
  return `${RANK_BASE}/hs/getBoardRankList?_appver=11.17.0&board_code=${encodeURIComponent(boardCode)}` +
    `&sort_type=price&direct=down&offset=${offset}&count=${count}`;
}

function boardRankUrl(boardType, offset, count) {
  return `${RANK_BASE}/pt/getRank?board_type=${encodeURIComponent(boardType)}` +
    `&sort_type=priceRatio&direct=down&offset=${offset}&count=${count}&_appver=11.17.0`;
}

/* ---------------- 榜单分页 ---------------- */

/**
 * 翻完一张腾讯榜单。按价格类会变的列排序时，相邻页重叠 20% 防漏；
 * 一遍不完整（found < total）再重扫，最多 3 遍。
 *
 * 容错（v1.5.53）：线上实测腾讯榜单接口偶发返回「别的榜单」——全市场榜单（aStock，
 * 请求 count=200）收到 100 条 + total 124（与行业板块 hy2 的总数一致），随后被完整性
 * 检查判为「腾讯全市场榜单分页不完整：100/124」，整次刷新直接失败。现在：
 *   - opt.validCode（该榜单应有的代码格式）：混入的其它榜单行（如 pt 板块代码）直接丢弃；
 *   - 首屏条数 < min(pageSize, total)（请求 200 条却只给 100 条）视为异常响应，
 *     不合并、退避后重拉首屏（每轮最多 2 次，最多 3 轮）；
 *   - total 小于单步长（offsets 为空）但 found < total 时不再 break 退出重试循环。
 * @returns {Promise<{total:number, rows:Array}>}
 */
async function fetchRankPages(buildUrl, pageSize, what, opt = {}) {
  const limit = Math.max(1, opt.limit || TENCENT_CONCURRENCY);
  const step = Math.max(1, Math.floor(pageSize * 0.8));
  const validCode = opt.validCode || null;
  const acceptRow = (rec) => !!(rec && rec.code && (!validCode || validCode.test(String(rec.code))));
  const found = new Map();
  let total = 0;
  let lastProblem = '';

  const fetchFirstPage = async () => {
    const first = await fetchJSONTencent(buildUrl(0, pageSize));
    if (!first || first.code !== 0 || !first.data || !Array.isArray(first.data.rank_list)) {
      throw new Error(`腾讯${what}接口返回异常`);
    }
    const list = first.data.rank_list.filter(acceptRow);
    const t = Number(first.data.total) || list.length;
    if (!t || !list.length || list.length < Math.min(pageSize, t)) {
      throw new Error(`腾讯${what}首屏数据异常（${list.length}/${t}）`);
    }
    return { list, total: t };
  };

  for (let pass = 0; pass < 3; pass++) {
    let page0 = null;
    for (let attempt = 0; attempt < 2 && !page0; attempt++) {
      try {
        page0 = await fetchFirstPage();
      } catch (e) {
        lastProblem = String(e && e.message || e);
        if (attempt === 0) await sleep(300);
      }
    }
    if (!page0) {
      // 首屏不可信：丢弃本次响应，不把残缺行并进 found
      await sleep(300 + pass * 400);
      continue;
    }
    total = page0.total;
    for (const rec of page0.list) found.set(String(rec.code), rec);
    const offsets = [];
    for (let off = step; off < total; off += step) offsets.push(off);
    if (offsets.length) {
      let done = 0;
      await pool(offsets.map((off) => async () => {
        try {
          const j = await fetchJSONTencent(buildUrl(off, pageSize));
          const list = j && j.code === 0 && j.data && Array.isArray(j.data.rank_list) ? j.data.rank_list : [];
          for (const rec of list) {
            if (acceptRow(rec)) found.set(String(rec.code), rec);
          }
        } catch (e) {
          /* 本轮缺页，交给完整性检查重扫 */
        } finally {
          done++;
          if (opt.onPage) {
            try { opt.onPage(done + 1, offsets.length + 1, found.size); } catch (e) { /* ignore */ }
          }
        }
      }), limit);
    }
    if (!total || found.size >= total) return { total, rows: Array.from(found.values()) };
    await sleep(300 + pass * 400);
  }
  if (lastProblem && (!total || found.size < total)) throw new Error(lastProblem);
  if (total && found.size < total) {
    throw new Error(`腾讯${what}分页不完整：${found.size}/${total}`);
  }
  return { total, rows: Array.from(found.values()) };
}

/* ---------------- 东财字段映射（纯函数） ---------------- */

/** 腾讯全市场榜单行 → 东财 f 字段行（不含 OHLC，需 qt.gtimg 补充） */
export function rankRowToEastmoney(rec) {
  if (!rec || !rec.code) return null;
  const m = /^(sh|sz|bj)(\d{6})$/.exec(String(rec.code));
  if (!m) return null;
  const code = m[2];
  const suspended = rec.state === 'S' || !(Number(rec.zxj) > 0);
  return {
    f12: code,
    f13: m[1] === 'sh' ? 1 : 0,
    f14: String(rec.name || '').trim(),
    f2: suspended ? '-' : num(rec.zxj),
    f3: suspended ? '-' : num(rec.zdf),
    f5: num(rec.volume),
    f6: num(rec.turnover) * 10000,
    f8: num(rec.hsl),
    f9: num(rec.pe_ttm),
    f10: num(rec.lb),
    f20: num(rec.zsz) * 1e8,
    f21: num(rec.ltsz) * 1e8,
    f23: num(rec.pn),
    f62: num(rec.zljlr) * 10000,
  };
}

/** 腾讯板块榜单行 → 东财 F_BOARD 字段行 */
export function boardRowToEastmoney(rec, type) {
  if (!rec || !rec.code) return null;
  const zgb = /^(\d+)\/(\d+)$/.exec(String(rec.zgb || ''));
  const up = zgb ? Number(zgb[1]) : NaN;
  const total = zgb ? Number(zgb[2]) : NaN;
  return {
    f2: num(rec.zxj),
    f3: num(rec.zdf),
    f12: String(rec.code),
    f14: String(rec.name || '').trim(),
    f62: num(rec.zljlr) * 10000,
    f104: up,
    f105: Number.isFinite(total) && Number.isFinite(up) ? Math.max(0, total - up) : NaN,
    f109: num(rec.zdf_d5),
    // 腾讯板块榜单没有 10 日涨幅字段（只有 5/20/60 日），留空让 UI 显示 --
    f160: NaN,
    _type: type,
    _provider: 'tencent',
  };
}

/**
 * 解析 qt.gtimg.cn 的 v_xxx="...~...~..." 行 → 东财字段行。
 * 字段位（实测 88 段）：3 现价 4 昨收 5 今开 6 成交量(手) 31 涨跌额 32 涨跌幅%
 * 33 最高 34 最低 37 成交额(万) 38 换手% 39 市盈率TTM 44 流通市值(亿) 45 总市值(亿)
 * 46 市净率 49 量比
 */
export function parseQtQuote(sym, parts) {
  const p = Array.isArray(parts) ? parts : String(parts || '').split('~');
  if (!p || p.length < 50) return null;
  const m = /^(sh|sz|bj)(\d{6})$/.exec(String(sym || ''));
  const code = String(p[2] || (m ? m[2] : '')).trim();
  if (!/^\d{6}$/.test(code)) return null;
  const price = num(p[3]);
  const prevClose = num(p[4]);
  const suspended = !(price > 0);
  const mult = (v, k) => { const n = num(v); return Number.isFinite(n) ? n * k : NaN; };
  return {
    f12: code,
    f13: m && m[1] === 'sh' ? 1 : 0,
    f14: String(p[1] || '').trim(),
    f2: suspended ? '-' : price,
    f3: suspended ? '-' : num(p[32]),
    f4: num(p[31]),
    f5: suspended ? 0 : num(p[6]),
    f6: suspended ? 0 : mult(p[37], 10000),
    f8: num(p[38]),
    f9: num(p[39]),
    f10: num(p[49]),
    f15: num(p[33]),
    f16: num(p[34]),
    f17: num(p[5]),
    f18: prevClose,
    f20: mult(p[45], 1e8),
    f21: mult(p[44], 1e8),
    f23: num(p[46]),
  };
}

/** 解析整段 qt.gtimg.cn 响应文本（GBK 已解码）→ Map<6位代码, row> */
export function parseQtText(text) {
  const out = new Map();
  const re = /v_([a-zA-Z0-9_]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const sym = m[1];
    if (!/^(sh|sz|bj)\d{6}$/.test(sym)) continue;
    const row = parseQtQuote(sym, m[2]);
    if (row && row.f12) out.set(row.f12, row);
  }
  return out;
}

/**
 * 解析腾讯日 K 数组 → parseKlines 可用的 "date,open,close,high,low,vol,amt" 字符串数组。
 * 腾讯行：[date, open, close, high, low, volume(手), {...}, 换手%, amount(万元), ...]
 */
export function parseTencentKlineRows(arr) {
  const lines = [];
  for (const r of arr || []) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const date = String(r[0] || '').trim();
    const open = num(r[1]);
    const close = num(r[2]);
    const high = num(r[3]);
    const low = num(r[4]);
    const vol = num(r[5]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (![open, close, high, low].every(Number.isFinite)) continue;
    const amtWan = r.length > 8 ? num(r[8]) : NaN;
    const amt = Number.isFinite(amtWan) ? amtWan * 10000 : NaN;
    lines.push(`${date},${open},${close},${high},${low},${Number.isFinite(vol) ? vol : 0},${Number.isFinite(amt) ? amt : 0}`);
  }
  return lines;
}

/** 解析分时数据 → 列式 K 线对象（与 parseKlines 返回结构一致） */
export function parseTencentMinute(payload, sym) {
  const node = payload && payload.data && payload.data[sym];
  const box = node && node.data;
  const list = box && Array.isArray(box.data) ? box.data : [];
  const rawDate = String((box && box.date) || (node && node.date) || '');
  const dateStr = /^\d{8}$/.test(rawDate)
    ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
    : '';
  const dates = [];
  const open = new Float64Array(list.length);
  const close = new Float64Array(list.length);
  const high = new Float64Array(list.length);
  const low = new Float64Array(list.length);
  const vol = new Float64Array(list.length);
  const amt = new Float64Array(list.length);
  let prevVol = 0;
  let prevAmt = 0;
  let n = 0;
  for (const item of list) {
    const parts = String(item || '').trim().split(/\s+/);
    if (parts.length < 4) continue;
    const hhmm = parts[0];
    if (!/^\d{4}$/.test(hhmm)) continue;
    const price = num(parts[1]);
    const cumVol = num(parts[2]);
    const cumAmt = num(parts[3]);
    if (!Number.isFinite(price)) continue;
    dates.push(`${dateStr || ''} ${hhmm.slice(0, 2)}:${hhmm.slice(2)}`.trim());
    open[n] = price; close[n] = price; high[n] = price; low[n] = price;
    vol[n] = Number.isFinite(cumVol) ? Math.max(0, cumVol - prevVol) : 0;
    amt[n] = Number.isFinite(cumAmt) ? Math.max(0, cumAmt - prevAmt) : 0;
    if (Number.isFinite(cumVol)) prevVol = cumVol;
    if (Number.isFinite(cumAmt)) prevAmt = cumAmt;
    n++;
  }
  return {
    dates: dates.slice(0, n),
    open: open.subarray(0, n),
    close: close.subarray(0, n),
    high: high.subarray(0, n),
    low: low.subarray(0, n),
    vol: vol.subarray(0, n),
    amt: amt.subarray(0, n),
    n,
  };
}

/* ---------------- 拉取实现 ---------------- */

/** 批量拉 qt.gtimg.cn 实时行情 → Map<6位代码, 东财字段行> */
export async function fetchTencentQuotes(codes, fields = '', opt = {}) {
  const list = Array.from(new Set((codes || []).map(String).filter((c) => /^\d{6}$/.test(c))));
  const out = new Map();
  if (!list.length) return out;
  const CHUNK = opt.chunk || 150;
  // qt.gtimg.cn 是直连腾讯，次数少（每批 150 只）且对突发并发敏感，单独限制在 8 并发以内
  const quoteLimit = Math.min(8, Math.max(1, opt.limit || 8));
  const chunks = [];
  for (let i = 0; i < list.length; i += CHUNK) chunks.push(list.slice(i, i + CHUNK));
  let done = 0;
  await pool(chunks.map((chunk) => async () => {
    try {
      const syms = chunk.map((c) => tencentSym(c));
      const text = await fetchGBKTextTencent(`${QT_BASE}/q=${syms.join(',')}`, opt.timeout || 10000);
      const map = parseQtText(text);
      for (const code of chunk) {
        const row = map.get(code);
        if (row) out.set(code, row);
      }
    } catch (e) {
      /* 该批失败，由调用方判断完整性 */
    } finally {
      done++;
      if (opt.onProgress) {
        try { opt.onProgress(done, chunks.length); } catch (e) { /* ignore */ }
      }
    }
  }), quoteLimit);
  return out;
}

/** 全市场快照（沪深 A 股，东财 f 字段） */
export async function fetchTencentSnapshot(opt = {}) {
  const limit = opt.limit || TENCENT_CONCURRENCY;
  const { rows: rankRows } = await fetchRankPages(
    (offset, count) => rankListUrl('aStock', offset, count),
    200,
    '全市场榜单',
    { limit, onPage: opt.onPage, validCode: /^(sh|sz|bj)\d{6}$/ },
  );
  const rows = [];
  for (const rec of rankRows) {
    if (!rec || !/^(sh|sz)\d{6}$/.test(String(rec.code))) continue;   // 与东财 FS_ALL 一致，仅沪深
    const row = rankRowToEastmoney(rec);
    if (row) {
      row._provider = 'tencent';   // 标记来源，供 loadAll 锁定同源板块，避免快照/板块混源
      rows.push(row);
    }
  }
  if (!rows.length) throw new Error('腾讯全市场榜单没有可用股票');

  // qt.gtimg 补充 OHLC / 今开 / 昨收 等快照字段
  const quoteMap = await fetchTencentQuotes(rows.map((r) => r.f12), '', {
    limit,
    timeout: opt.timeout || 10000,
    onProgress: (done, total) => {
      if (opt.onQuoteProgress) {
        try { opt.onQuoteProgress(done, total, 1, 1); } catch (e) { /* ignore */ }
      }
    },
  });
  for (const row of rows) {
    const q = quoteMap.get(row.f12);
    if (!q) continue;
    // qt 字段覆盖价格类字段；行情源里 f62（主力净流入）保留榜单值
    for (const key of ['f2', 'f3', 'f5', 'f6', 'f8', 'f9', 'f10', 'f15', 'f16', 'f17', 'f18', 'f20', 'f21', 'f23']) {
      if (q[key] !== undefined) row[key] = q[key];
    }
  }
  return rows;
}

/** 概念 + 行业板块（腾讯申万二级行业 + 概念） */
export async function fetchTencentBoards(opt = {}) {
  const limit = opt.limit || TENCENT_CONCURRENCY;
  const [indu, concept] = await Promise.all([
    fetchRankPages((offset, count) => boardRankUrl('hy2', offset, count), 100, '行业板块', { limit, validCode: /^pt[0-9A-Za-z]+$/ }),
    fetchRankPages((offset, count) => boardRankUrl('gn', offset, count), 100, '概念板块', { limit, validCode: /^pt[0-9A-Za-z]+$/ }),
  ]);
  const out = [];
  for (const rec of concept.rows) {
    const b = boardRowToEastmoney(rec, 'concept');
    if (b) out.push(b);
  }
  for (const rec of indu.rows) {
    const b = boardRowToEastmoney(rec, 'industry');
    if (b) out.push(b);
  }
  return out;
}

/**
 * 拉某个腾讯板块（pt 代码）的全部成分原始行（带 60 秒内存缓存）。
 * 同一次加载里，板块成分会先被 enrichTencentMembership 拉一遍做归属回填，
 * 随后主线 Top 板块又要 fetchBoardConstituents 拉成分；缓存让后者直接命中，省一轮转发往返。
 */
async function fetchBoardMemberRankRows(boardCode, innerLimit = 2) {
  const code = String(boardCode || '');
  const hit = boardMemberCache.get(code);
  if (hit && Date.now() - hit.at < BOARD_MEMBER_TTL) return hit.rows;
  const { rows } = await fetchRankPages(
    (offset, count) => rankListUrl(code, offset, count),
    200,
    '板块成分',
    { limit: innerLimit, validCode: /^(sh|sz|bj)\d{6}$/ },
  );
  boardMemberCache.set(code, { at: Date.now(), rows });
  return rows;
}

/** 清空板块成分缓存（测试用 / 手动刷新时调用） */
export function clearTencentCache() {
  boardMemberCache.clear();
}

/** 板块成分股（腾讯 pt 代码） */
export async function fetchTencentBoardConstituents(boardCode, opt = {}) {
  const code = String(boardCode || '').trim();
  if (!/^pt[0-9A-Za-z]+$/.test(code)) throw new TypeError('无效板块代码');
  const rankRows = await fetchBoardMemberRankRows(code, opt.limit || 2);
  const out = [];
  for (const rec of rankRows) {
    if (!rec || !/^(sh|sz)\d{6}$/.test(String(rec.code))) continue;
    const row = rankRowToEastmoney(rec);
    if (row) out.push(row);
  }
  return out;
}

/** 指数行情（上证/深证/创业板/科创50/中证500） */
export async function fetchTencentIndexes(opt = {}) {
  const syms = ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'sz399905'];
  const text = await fetchGBKTextTencent(`${QT_BASE}/q=${syms.join(',')}`, opt.timeout || 8000);
  const map = parseQtText(text);
  const out = [];
  for (const sym of syms) {
    const code = sym.slice(2);
    const row = map.get(code);
    if (row) out.push(row);
  }
  return out;
}

/** 直连腾讯 web.ifzq.gtimg.cn 取 JSON（该域名带 CORS 头，不过转发；失败由调用方回退转发端点） */
async function fetchJSONDirect(url, timeout = DEFAULT_TIMEOUT) {
  const buf = await fetchBytes(url, timeout);
  const text = new TextDecoder('utf-8').decode(buf).trim();
  if (text.startsWith('{')) return JSON.parse(text);
  const idx = text.indexOf('{');
  if (idx >= 0) return JSON.parse(text.slice(idx));
  throw new Error('腾讯日 K 响应不是合法 JSON');
}

/** 个股日 K（前复权），返回 parseKlines 同结构 */
export async function fetchTencentKline(code, lmt = 120, opt = {}) {
  const sym = tencentSym(code);
  const n = Math.max(1, lmt | 0);
  const timeout = opt.timeout || 12000;
  let arr = null;
  try {
    const j = await fetchJSONDirect(`${KLINE_WEB}?param=${sym},day,,,${n},qfq`, timeout);
    const d = j && j.data && j.data[sym];
    arr = d && (d.qfqday || d.day);
  } catch (e) {
    arr = null;
  }
  if (!Array.isArray(arr) || !arr.length) {
    const url = `${STOCK_APP}/newfqkline/get?param=${sym},day,,,${n},qfq`;
    const j = await fetchJSONTencent(url, timeout);
    const d = j && j.data && j.data[sym];
    arr = d && (d.qfqday || d.day);
  }
  if (!Array.isArray(arr) || !arr.length) throw new Error('腾讯日 K 无数据');
  return arr;
}

/** 指数日 K（腾讯符号），返回原始行数组，交 parseTencentKlineRows 转换 */
export async function fetchTencentIndexKline(secid = '1.000001', lmt = 250, opt = {}) {
  const sym = symFromSecid(secid);
  const n = Math.max(1, lmt | 0);
  const timeout = opt.timeout || 12000;
  let arr = null;
  try {
    const j = await fetchJSONDirect(`${KLINE_WEB}?param=${sym},day,,,${n},`, timeout);
    const d = j && j.data && j.data[sym];
    arr = d && (d.day || d.qfqday);
  } catch (e) {
    arr = null;
  }
  if (!Array.isArray(arr) || !arr.length) {
    const url = `${STOCK_APP}/newfqkline/get?param=${sym},day,,,${n},`;
    const j = await fetchJSONTencent(url, timeout);
    const d = j && j.data && j.data[sym];
    arr = d && (d.day || d.qfqday);
  }
  if (!Array.isArray(arr) || !arr.length) throw new Error('腾讯指数日 K 无数据');
  return arr;
}

/** 分时（1 分钟） */
export async function fetchTencentMinute(code, opt = {}) {
  const sym = tencentSym(code);
  const url = `${STOCK_APP}/minute/query?code=${sym}`;
  const j = await fetchJSONTencent(url, opt.timeout || 8000);
  const kl = parseTencentMinute(j, sym);
  if (!kl.n) throw new Error('腾讯分时无数据');
  return kl;
}

/** 服务端时间：用上证分时最后一条的时间戳 */
export async function fetchTencentServerClock(opt = {}) {
  const sym = 'sh000001';
  const url = `${STOCK_APP}/minute/query?code=${sym}`;
  const j = await fetchJSONTencent(url, opt.timeout || 6000);
  const node = j && j.data && j.data[sym];
  const box = node && node.data;
  const list = box && Array.isArray(box.data) ? box.data : [];
  if (!list.length) return null;
  const last = String(list[list.length - 1]).trim().split(/\s+/)[0];
  if (!/^\d{4}$/.test(last)) return null;
  const rawDate = String((box && box.date) || (node && node.date) || '');
  let dateStr = '';
  if (/^\d{8}$/.test(rawDate)) dateStr = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
  else {
    try {
      const d = new Date();
      dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    } catch (e) { dateStr = ''; }
  }
  return { dateStr, hhmm: `${last.slice(0, 2)}:${last.slice(2)}`, ts: Date.now() };
}

/**
 * 腾讯备用源的板块归属补全：
 *   1) 拉全部申万二级行业成分 → 回填每只股票的 f100（行业名）
 *   2) 拉 主线 Top + 退潮 Bottom 板块的成分 → 回填 f103（概念串）
 * 直接在 rows 上原地修改。失败的单板块忽略，不影响整体。
 */
export async function enrichTencentMembership(rows, boards, ml, opt = {}) {
  const limit = opt.limit || TENCENT_CONCURRENCY;
  const rowByCode = new Map();
  for (const r of rows || []) {
    if (r && r.f12) rowByCode.set(String(r.f12), r);
  }
  const industry = (boards || []).filter((b) => b && b._type === 'industry' && b._provider === 'tencent');
  const hot = [...((ml && ml.top) || []), ...((ml && ml.bottom) || [])]
    .filter((b) => b && b._provider === 'tencent' && b._type !== 'industry');
  const need = new Map();
  for (const b of [...industry, ...hot]) {
    if (b.f12) need.set(String(b.f12), b);
  }
  const list = Array.from(need.values());
  if (!list.length) return;

  let done = 0;
  const results = new Array(list.length);
  await pool(list.map((b, i) => async () => {
    try {
      const mem = await fetchBoardMemberRankRows(String(b.f12), 2);
      const codes = [];
      for (const rec of mem) {
        const m = rec && rec.code && /^(sh|sz)(\d{6})$/.exec(String(rec.code));
        if (m) codes.push(m[2]);
      }
      results[i] = { board: b, codes };
    } catch (e) {
      results[i] = null;
    } finally {
      done++;
      if (opt.onProgress) {
        try { opt.onProgress(done, list.length); } catch (e) { /* ignore */ }
      }
    }
  }), limit);

  for (const res of results) {
    if (!res) continue;
    const { board, codes } = res;
    for (const code of codes) {
      const row = rowByCode.get(code);
      if (!row) continue;
      if (board._type === 'industry') {
        if (!row.f100) row.f100 = board.f14;
      } else {
        const parts = String(row.f103 || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (!parts.includes(board.f14)) parts.push(board.f14);
        row.f103 = parts.join(',');
      }
    }
  }
}