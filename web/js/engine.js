/* ============================================================
   engine.js — 编排层：拉数据 → 建池 → 主线 → 大盘 → 因子 → 打分 → 计划
   ============================================================ */

import {
  fetchSnapshot, fetchBoards, fetchBoardConstituents, fetchIndexKline, fetchLimitPool,
  fetchQuotes, fetchKlines, ymd, klineQuality, F_SNAP_LITE, enrichTencentMembership,
  activeDataSource, TENCENT_CONCURRENCY, clearTencentCache, isEastmoneyUsable,
} from './api.js';
import {
  buildUniverse, normalizeStock, poolToMap, limitPrices, cloneStats,
} from './universe.js';
import {
  analyzeMainline, annotatePool, mainlineTrend, topBoardConstituents, rankBoardConstituents,
} from './mainline.js';
import { resolveFilterConfig, serializeConfig, setRule } from './filters.js';
import { analyzeMarket, levelByScore } from './market.js';
import { computeFactors } from './indicators.js';
import {
  scoreCandidates, applyPortfolioConstraints, buildReason,
  applyStage1, applyStage2, relaxStage2, computeLeader, computeLimitUp,
  STRATEGY_KEYS, getStrategy, strategyFilter,
} from './strategy.js';
import { buildDailyPlan } from './plan.js';
import { TAIL_START_MIN, TAIL_END_MIN, TAIL_START_H, TAIL_START_M } from './constants.js';
import {
  settingsLoad, snapshotSaveAll, snapshotLoadAll, boardsSaveAll, boardsLoadAll,
  klinesSaveMany, klinesGetMany, klinesCount, klineAppendToday,
  boardDailySave, planSave, metaGet, metaSet,
} from './store.js';

/**
 * 涨停板战法专用股票池：与基础池相同，但不剔除已封板 / 一字板（可排板买入）。
 * @returns {{pool:Array, qualified:Array}}
 */
export function limitupPool(rows, settings, ml) {
  const base = resolveFilterConfig(settings && settings.filterConfig, settings || {});
  const cfg = serializeConfig({ ...base, base: setRule(base.base, 'limitUp', { on: false }) });
  const { pool } = buildUniverse(rows, { ...(settings || {}), filterConfig: cfg });
  const { qualified } = annotatePool(pool, ml);
  return { pool, qualified };
}

/** 拉 K 线的候选上限（平衡流量与覆盖面） */
export const KLINE_CAP = 180;
/**
 * 单次拉 K 线根数。
 * 用 250 而不是 130：push2his 一次就返回完整一年窗口，多要 120 根只多约 3 KB gzip，
 * 但让 MA60 / 60 日回撤 / 20 日动量 / 回测（需要 refKl.n ≥ 90）都有充足样本。
 */
export const KLINE_LEN = 250;
/** 缓存里少于这个根数就视为旧版残缺缓存，强制重拉 */
const KLINE_MIN_ACCEPT = 200;

/** 判断是否交易时段 */
export function marketPhase(now = new Date()) {
  const d = now.getDay();
  if (d === 0 || d === 6) return 'weekend';
  const m = now.getHours() * 60 + now.getMinutes();
  if (m < 9 * 60 + 15) return 'pre';
  if (m < 9 * 60 + 30) return 'auction';
  if (m < 11 * 60 + 30) return 'morning';
  if (m < 13 * 60) return 'lunch';
  if (m < TAIL_START_MIN) return 'afternoon';
  if (m < TAIL_END_MIN) return 'tail';   // 尾盘挂单窗口（14:55–15:00，见 constants.js）
  return 'closed';
}

/** 情绪接力盘中只用最近已收盘 K 线计算趋势与量能，避免把半日成交量当全天量。 */
export function strategyFactorEndIndex(kl, strategy, dateStr, phase) {
  const last = kl && Number.isInteger(kl.n) ? kl.n - 1 : -1;
  if (last < 0 || strategy !== 'emotionRelay' || phase === 'closed' || phase === 'weekend') {
    return last;
  }
  const candleDate = String(kl.dates && kl.dates[last] || '').replace(/-/g, '');
  const sessionDate = String(dateStr || '').replace(/-/g, '');
  return candleDate && candleDate === sessionDate ? last - 1 : last;
}

/** 指数日 K 是否已确认当前日期为交易日。 */
export function isTradingDate(indexKl, now = new Date(), cachedDate = '') {
  const today = ymd(now);
  const dates = indexKl && indexKl.dates;
  if (Array.isArray(dates) && dates.length
    && String(dates[dates.length - 1]).replace(/-/g, '') === today) return true;
  return String(cachedDate || '').replace(/-/g, '') === today;
}

/** 距离尾盘窗口开始的毫秒数（负数表示已进入/已过） */
export function msToTail(now = new Date()) {
  const t = new Date(now);
  t.setHours(TAIL_START_H, TAIL_START_M, 0, 0);
  return t.getTime() - now.getTime();
}

/* ---------------- 数据加载 ---------------- */

/**
 * 全量刷新（冷启动 / 手动刷新）。
 * @param {object} opt { onProgress, forceBoards, settings }
 */
export async function loadAll(opt = {}) {
  const onProgress = opt.onProgress || (() => {});
  const settings = opt.settings || (await settingsLoad());
  const dateStr = ymd();

  const t0 = Date.now();
  // 本次加载内板块成分只复用内存缓存（归属回填 → 主线成分股），每次全量刷新从新开始
  clearTencentCache();

  // 1~3. 快照 / 板块 / 指数与涨跌停池
  //
  // 两种路径：
  // A. 已处于东财冷却期（本次确定走腾讯备用源）：快照、板块、指数三者都走腾讯，
  //    数据源已锁定同源，互不依赖 → 全部并行，首次打开少等 5~10 秒。
  //    东财涨跌停池（push2ex）在此模式下不可达，跳过不请求；市场情绪自动改用
  //    快照广度里的涨跌停家数兜底（见 market.js sentimentScore）。
  // B. 东财可用：必须「先快照（确定数据源与可用性）→ 再串行拉同源板块 → 指数/涨跌停池」。
  //    曾尝试把 fetchBoards 与快照并行发起，结果快照降级腾讯、板块却走了东财 BK，
  //    两源混用导致腾讯快照行没有 f100/f103、主线匹配 0 只、候选全空（v1.5.49 事故）。
  const snapshotOpt = {
    fields: F_SNAP_LITE + ',f9,f10,f23,f21,f62,f100,f103',
    limit: 6,
    onPage: (done, total) => {
      onProgress({
        phase: 'snapshot',
        pct: 2 + (done / total) * 36,
        text: `拉取全市场行情 ${done}/${total} 页`,
      });
    },
    onQuoteProgress: (done, total, round, maxRounds) => {
      const progress = ((round - 1) + done / total) / maxRounds;
      onProgress({
        phase: 'snapshot-quotes',
        pct: 38 + progress * 2,
        text: `校准生产行情（第 ${round}/${maxRounds} 轮）${done}/${total} 批`,
      });
    },
  };

  let rows;
  let boards;
  let indexKl;
  let ztPool;
  let dtPool;
  let snapshotTencent;

  if (!isEastmoneyUsable()) {
    onProgress({ phase: 'snapshot', pct: 2, text: '拉取全市场行情…' });
    const [rowsR, boardsR, indexR] = await Promise.all([
      fetchSnapshot(snapshotOpt).then((r) => {
        onProgress({ phase: 'snapshot', pct: 40, text: `已获取 ${r.length} 只股票` });
        return r;
      }),
      fetchBoards({ limit: 6, source: 'tencent' }).then((b) => {
        onProgress({ phase: 'boards', pct: 56, text: `已获取 ${b.length} 个板块` });
        return b;
      }),
      fetchIndexKline('1.000001', 250).catch(() => null).then((k) => {
        onProgress({ phase: 'index', pct: 64, text: '指数与涨跌停数据就绪' });
        return k;
      }),
    ]);
    rows = rowsR;
    boards = boardsR;
    indexKl = indexR;
    ztPool = { total: 0, pool: [] };
    dtPool = { total: 0, pool: [] };
    if (!rows.length) throw new Error('全市场行情为空，请检查网络');
    snapshotTencent = true;
  } else {
    // 1) 全市场快照
    onProgress({ phase: 'snapshot', pct: 2, text: '拉取全市场行情…' });
    rows = await fetchSnapshot(snapshotOpt);
    if (!rows.length) throw new Error('全市场行情为空，请检查网络');
    onProgress({ phase: 'snapshot', pct: 40, text: `已获取 ${rows.length} 只股票` });

    // 2) 板块（快照确定数据源之后串行拉取，保证快照与板块同源）
    //    快照为腾讯备用源时显式锁定 source='tencent'：不论中途 emUsable() 如何变化，
    //    板块都走腾讯 pt 代码，杜绝「腾讯快照 + 东财 BK 板块」混源导致候选为空。
    snapshotTencent = rows.some((r) => r && r._provider === 'tencent');
    onProgress({ phase: 'boards', pct: 42, text: '拉取概念与行业板块…' });
    boards = await fetchBoards({ limit: 6, source: snapshotTencent ? 'tencent' : undefined });
    onProgress({ phase: 'boards', pct: 56, text: `已获取 ${boards.length} 个板块` });

    // 3) 指数 K 线 + 涨跌停池（并行）
    onProgress({ phase: 'index', pct: 58, text: '拉取指数与涨跌停数据…' });
    [indexKl, ztPool, dtPool] = await Promise.all([
      fetchIndexKline('1.000001', 250).catch(() => null),
      snapshotTencent ? Promise.resolve({ total: 0, pool: [] }) : fetchLimitPool('up', dateStr).catch(() => ({ total: 0, pool: [] })),
      snapshotTencent ? Promise.resolve({ total: 0, pool: [] }) : fetchLimitPool('down', dateStr).catch(() => ({ total: 0, pool: [] })),
    ]);
    onProgress({ phase: 'index', pct: 64, text: '指数与涨跌停数据就绪' });
  }

  // 3.5 备用行情源（腾讯）：快照行不带板块归属字段（f100/f103），
  //     需从板块成分股反查回填，否则主线门槛匹配不到任何个股。
  if (boards.some((b) => b && b._provider === 'tencent')) {
    const previewCfg = resolveFilterConfig(settings.filterConfig, settings);
    const previewMl = analyzeMainline(boards, previewCfg.mainline);
    onProgress({ phase: 'membership', pct: 65, text: '补全个股所属板块（备用行情源）…' });
    try {
      await enrichTencentMembership(rows, boards, previewMl, {
        limit: TENCENT_CONCURRENCY,
        onProgress: (done, total) => {
          onProgress({ phase: 'membership', pct: 65, text: `补全个股所属板块 ${done}/${total}` });
        },
      });
    } catch (error) {
      console.warn('备用行情源板块归属补全失败', error);
    }
  }

  // 4. 建池（基础过滤条件由设置里的 filterConfig 决定）
  const { pool, stats, budgetPerStock, filterConfig } = buildUniverse(rows, settings);
  onProgress({ phase: 'pool', pct: 66, text: `股票池 ${pool.length} 只` });

  // 过滤上下文：单只预算与主线 TopN 都会影响条件求值
  const filterCtx = { budgetPerStock, topN: filterConfig.mainline.topN };

  // 5. 主线（门槛可配置：TopN / 退潮剔除 / 是否启用）
  const ml = analyzeMainline(boards, filterConfig.mainline);
  const { qualified, stats: mlStats } = annotatePool(pool, ml);
  const snapshotStocks = rows.map(normalizeStock);
  const snapshotMembers = topBoardConstituents(snapshotStocks, ml);
  const mainlineStocks = await Promise.all(ml.top.slice(0, 6).map(async (board, index) => {
    try {
      const members = await fetchBoardConstituents(board.f12);
      if (!members.length) throw new Error(`板块 ${board.name} 成分股为空`);
      return rankBoardConstituents(board, members.map(normalizeStock));
    } catch (error) {
      console.warn(`无法获取板块「${board.name}」成分股，使用全市场快照匹配回退`, error);
      return snapshotMembers[index] || { name: board.name, stocks: [] };
    }
  }));
  onProgress({
    phase: 'mainline', pct: 70,
    text: `主线 ${ml.top.length} 个，过门槛 ${qualified.length} 只`,
  });

  // 6. 拉 K 线：各策略的 stage1 候选按配额取样，保证每个策略都有 K 线可用
  const quota = Math.ceil(KLINE_CAP / STRATEGY_KEYS.length);
  const wantCodes = new Set();
  const want = [];
  const ztQualified = limitupPool(rows, settings, ml).qualified;
  for (const k of STRATEGY_KEYS) {
    const src = k === 'limitup' ? ztQualified : qualified;
    for (const s of applyStage1(src, k, null, filterConfig, filterCtx).slice(0, quota)) {
      if (wantCodes.has(s.code)) continue;
      wantCodes.add(s.code);
      want.push(s);
    }
  }
  // 配额没填满（策略池高度重叠）时用主线分补齐，尽量用满 K 线预算
  if (want.length < KLINE_CAP) {
    for (const s of qualified) {
      if (want.length >= KLINE_CAP) break;
      if (wantCodes.has(s.code)) continue;
      wantCodes.add(s.code);
      want.push(s);
    }
  }
  const codes = want.map((s) => s.code);
  const cachedRaw = await klinesGetMany(codes);

  // 旧版缓存里可能是 push2test 的残缺 K 线（缺 bar / 根数不足），必须淘汰重拉，
  // 否则用户升级后看到的仍是算错的 MA60 与回撤。
  const cached = new Map();
  const stale = [];
  for (const [code, kl] of cachedRaw) {
    const q = klineQuality(kl);
    if (q.ok) cached.set(code, kl);
    else stale.push(code);
  }
  const missing = codes.filter((c) => !cached.has(c));

  onProgress({
    phase: 'kline', pct: 72,
    text: missing.length
      ? `补拉 K 线 ${missing.length} 只${stale.length ? `（淘汰残缺缓存 ${stale.length} 只）` : ''}…`
      : `K 线全部命中缓存 ${cached.size} 只`,
  });

  if (missing.length) {
    const fetched = await fetchKlines(missing, KLINE_LEN, {
      limit: 6,
      onProgress: (done, total) => {
        onProgress({
          phase: 'kline',
          pct: 72 + (done / total) * 20,
          text: `拉取 K 线 ${done}/${total}`,
        });
      },
    });
    // 只接受质量合格的 K 线，残缺的宁可不入库也不污染因子计算
    const good = new Map();
    for (const [k, v] of fetched) {
      if (klineQuality(v).ok) good.set(k, v);
    }
    if (good.size) {
      await klinesSaveMany(good);
      for (const [k, v] of good) cached.set(k, v);
    }
  }

  // 7. 用当日快照补齐今日未完成 bar（含涨停板战法池里的已封板股）
  const poolMap = poolToMap(pool.concat(ztQualified));
  for (const [code, kl] of cached) {
    const s = poolMap.get(code);
    if (!s || !isFinite(s.open) || !isFinite(s.price)) continue;
    klineAppendToday(kl, dateStr, s.open, s.high, s.low, s.price, s.vol);
  }
  onProgress({ phase: 'kline', pct: 92, text: 'K 线就绪' });

  // 8. 落库
  // 数据来源按本次实际用到的数据源标记（快照/板块任一来自腾讯即标 tencent），
  // 不用 activeDataSource()：它可能被后续其他请求（如指数）翻转，导致标签与实际数据不符。
  const usedTencent = snapshotTencent || boards.some((b) => b && b._provider === 'tencent');
  const state = {
    dateStr,
    rows,
    pool,
    poolStats: stats,
    budgetPerStock,
    filterConfig,
    boards,
    ml,
    mainlineStocks,
    mlStats,
    indexKl,
    ztPool,
    dtPool,
    klines: cached,
    settings,
    dataSource: usedTencent ? 'tencent' : 'eastmoney',
    loadedAt: Date.now(),
    elapsed: Date.now() - t0,
  };

  // 异步保存，不阻塞
  snapshotSaveAll(rows).catch((error) => console.warn('无法保存全市场快照缓存', error));
  boardsSaveAll(boards).catch(() => {});
  boardDailySave(dateStr, ml.top.map((b) => ({
    name: b.name, score: b.score, f3: b.f3, f109: b.f109,
  }))).catch(() => {});
  metaSet('lastLoad', { dateStr, at: Date.now(), pool: pool.length }).catch(() => {});

  onProgress({ phase: 'done', pct: 100, text: '数据加载完成' });
  return state;
}

/**
 * 轻量刷新：只刷候选池行情（尾盘模式用），K 线走缓存。
 * @param {object} state 上一次的 state
 */
export async function refreshPoolOnly(state, opt = {}) {
  const onProgress = opt.onProgress || (() => {});
  const dateStr = ymd();
  const pool = state.pool;
  if (!pool || !pool.length) throw new Error('股票池为空，请先全量刷新');

  onProgress({ phase: 'quotes', pct: 10, text: '刷新候选池行情…' });
  const codes = pool.map((s) => s.code);
  const quotes = await fetchQuotes(codes, F_SNAP_LITE + ',f9,f10,f62,f100,f103', {
    limit: 5,
    onProgress: (done, total) => {
      onProgress({
        phase: 'quotes',
        pct: 10 + (done / total) * 60,
        text: `刷新行情 ${done}/${total}`,
      });
    },
  });

  // 用新行情覆盖 pool 中的实时字段
  const qmap = new Map();
  for (const q of quotes) qmap.set(String(q.f12), q);

  const nextPool = [];
  for (const s of pool) {
    const q = qmap.get(s.code);
    if (!q) { nextPool.push(s); continue; }
    nextPool.push({
      ...s,
      price: typeof q.f2 === 'number' ? q.f2 : s.price,
      chgPct: typeof q.f3 === 'number' ? q.f3 : s.chgPct,
      vol: typeof q.f5 === 'number' ? q.f5 : s.vol,
      amount: typeof q.f6 === 'number' ? q.f6 : s.amount,
      turnover: typeof q.f8 === 'number' ? q.f8 : s.turnover,
      high: typeof q.f15 === 'number' ? q.f15 : s.high,
      low: typeof q.f16 === 'number' ? q.f16 : s.low,
      open: typeof q.f17 === 'number' ? q.f17 : s.open,
      prevClose: typeof q.f18 === 'number' ? q.f18 : s.prevClose,
      mktCap: typeof q.f20 === 'number' ? q.f20 : s.mktCap,
      mainInflow: typeof q.f62 === 'number' ? q.f62 : s.mainInflow,
      industry: q.f100 || s.industry,
      concepts: q.f103 || s.concepts,
    });
  }

  // 更新今日 bar
  const poolMap = poolToMap(nextPool);
  for (const [code, kl] of state.klines) {
    const s = poolMap.get(code);
    if (!s || !isFinite(s.open) || !isFinite(s.price)) continue;
    klineAppendToday(kl, dateStr, s.open, s.high, s.low, s.price, s.vol);
  }

  onProgress({ phase: 'done', pct: 100, text: '行情刷新完成' });

  return { ...state, pool: nextPool, dateStr, refreshedAt: Date.now(), dataSource: activeDataSource() };
}

/* ---------------- 计算 ---------------- */

/**
 * 只用已缓存的快照重算「股票池 + 主线」——不联网，毫秒级。
 * 用户在设置页改了过滤条件后走这条路径，避免为了改一个阈值重拉全市场数据。
 * @param {object} state  loadAll 产出的 state（需含 rows / boards）
 * @param {object} settings 新设置
 * @returns {object} 新的 state
 */
export function rebuildPool(state, settings) {
  const s = { ...state.settings, ...(settings || {}) };
  const { pool, stats, budgetPerStock, filterConfig } = buildUniverse(state.rows, s);
  const ml = analyzeMainline(state.boards, filterConfig.mainline);
  const { qualified, stats: mlStats } = annotatePool(pool, ml);
  return {
    ...state,
    settings: s,
    pool,
    poolStats: stats,
    budgetPerStock,
    filterConfig,
    ml,
    mlStats,
    qualifiedCount: qualified.length,
  };
}

/**
 * 从 state 计算完整分析结果（纯计算，无网络）。
 * @param {object} state
 * @param {object} opt { strategy, capital, maxPicks }
 */
export function analyze(state, opt = {}) {
  const settings = { ...state.settings, ...(opt.settings || {}) };
  const strategy = opt.strategy || settings.strategy || 'balanced';
  const capital = opt.capital || settings.capital || 50000;

  // 1. 大盘
  const market = analyzeMarket({
    indexKl: state.indexKl,
    snapshot: state.rows,
    ztPool: state.ztPool,
    dtPool: state.dtPool,
  });
  const level = market.level;

  // 2. 主线（门槛可配置：TopN / 退潮剔除 / 是否启用）
  // 过滤配置以「当前设置」为唯一真值源：用户刚保存的条件必须立刻生效，
  // 不能退回用 state 里加载时算好的那份（那正是「改了条件不同步生效」的来源）。
  const filterConfig = resolveFilterConfig(settings.filterConfig, settings);
  const filterCtx = {
    budgetPerStock: state.budgetPerStock || (capital * 0.80) / Math.max(1, settings.maxPicks || 5),
    topN: filterConfig.mainline.topN,
  };
  const ml = state.ml;
  const annotated = annotatePool(state.pool, ml);
  const mlStats = annotated.stats;
  // 涨停板战法：股票池不剔除已封板，可排板买入
  const qualified = strategy === 'limitup'
    ? limitupPool(state.rows || [], settings, ml).qualified
    : annotated.qualified;
  let marketRows = [];
  if (strategy === 'dragon' || strategy === 'limitup') {
    const marketSnapshot = (state.rows || []).map(normalizeStock);
    marketRows = annotatePool(marketSnapshot, ml).all;
  }

  // 3. 过滤明细：基础链 → 主线门槛 → 该策略 stage1（快照级门槛）
  const poolStats = cloneStats(state.poolStats);
  poolStats.section('主线门槛（所有策略共用）');
  poolStats.add(filterConfig.mainline.on === false
    ? '主线门槛已关闭'
    : `属于主线 Top${filterConfig.mainline.topN}${filterConfig.mainline.avoidBottom === false ? '' : ' 且不在退潮'}`,
  state.pool.length, qualified.length);

  const strategyName = getStrategy(strategy).name;
  poolStats.section(`${strategyName} · 专属门槛`);
  const stage1Rows = applyStage1(qualified, strategy, poolStats, filterConfig, filterCtx);

  // 3.5 各策略的初筛候选规模对比（同一 qualified 集合，仅 stage1，不带统计）
  const strategyPoolCounts = {};
  for (const k of STRATEGY_KEYS) {
    strategyPoolCounts[k] = applyStage1(qualified, k, null, filterConfig, filterCtx).length;
  }

  // 4. 因子
  const withFactors = [];
  const phase = marketPhase();
  for (const s of stage1Rows) {
    const kl = state.klines.get(s.code);
    if (!kl) continue;
    const endIndex = strategyFactorEndIndex(kl, strategy, state.dateStr, phase);
    const f = computeFactors(kl, s.code, endIndex);
    if (!f) continue;
    withFactors.push({
      ...s,
      ...f,
      mainScore: s.mainScore,
      mainRank: s.mainRank,
    });
  }

  // 4.5 龙头策略使用全市场快照作为关注度、活跃度与综合龙头度的排名基准。
  const withLeader = strategy === 'dragon'
    ? computeLeader(withFactors, marketRows)
    : strategy === 'limitup'
      ? computeLimitUp(withFactors, marketRows, state.ztPool)
      : withFactors;

  // 5. stage2（K 线因子门槛）+ 保底放宽
  const stage2Rows = applyStage2(withLeader, strategy, poolStats, filterConfig, filterCtx);
  const filtered = strategy === 'emotionRelay'
    ? { rows: stage2Rows, relaxed: null }
    : relaxStage2(stage2Rows, withLeader, qualified, poolStats);
  const finalRows = filtered.rows;

  // 6. 打分（在「过完策略专属门槛」的最终候选上做横截面标准化）
  const scored = scoreCandidates(finalRows, strategy);

  // 7. 组合约束
  const maxPicks = Math.min(opt.maxPicks || settings.maxPicks || 5, level.picks);
  const picks = applyPortfolioConstraints(scored, maxPicks, {
    maxPerIndustry: 2,
    maxPerBoard: 2,
  });

  // 8. 买入计划
  const plan = buildDailyPlan(picks, {
    capital,
    level,
    klines: state.klines,
    strategyKey: strategy,
  });

  // 补入选理由
  for (const it of plan.items) {
    const src = picks.find((p) => p.code === it.code);
    if (src) it.reason = buildReason(src);
  }

  // 9. 主线趋势
  const trend = mainlineTrend(ml, []);

  return {
    dateStr: state.dateStr,
    market,
    level,
    ml,
    mainlineStocks: state.mainlineStocks || [],
    mlStats,
    poolStats,
    universeSize: state.pool.length,
    strategyName,
    strategyPoolCounts,
    strategyFilters: {
      key: strategy,
      name: strategyName,
      stage1: (strategyFilter(strategy, filterConfig, filterCtx).stage1 || []).map((f) => f.label),
      stage2: (strategyFilter(strategy, filterConfig, filterCtx).stage2 || []).map((f) => f.label),
    },
    filterConfig,
    qualifiedCount: qualified.length,
    factorCount: withFactors.length,
    candidateCount: finalRows.length,
    relaxed: filtered.relaxed,
    scored,
    picks,
    plan,
    trend,
    strategy,
    capital,
    loadedAt: state.loadedAt,
    refreshedAt: state.refreshedAt || state.loadedAt,
    dataSource: state.dataSource || activeDataSource(),
  };
}

/**
 * 一键完整流程：加载 + 分析 + 落库计划
 */
export async function runFull(opt = {}) {
  const state = await loadAll(opt);
  const result = analyze(state, opt);
  if (result.plan && result.plan.items.length) {
    await planSave(state.dateStr, {
      items: result.plan.items.map((x) => ({
        code: x.code, name: x.name, bid: x.bid, shares: x.shares,
        stop: x.stop, tp1: x.tp1, tp2: x.tp2, price: x.price,
      })),
      level: result.level.key,
      score: result.market.score,
      totalAmount: result.plan.totalAmount,
      capital: result.capital,
    }).catch(() => {});
  }
  return { state, result };
}

/* ---------------- 离线恢复 ---------------- */

/** 尝试从 IndexedDB 恢复上次的数据（离线可用） */
export async function restoreFromCache() {
  const rows = await snapshotLoadAll();
  if (!rows || !rows.length) return null;
  const boards = await boardsLoadAll();
  const last = await metaGet('lastLoad', null);
  return { rows, boards, last };
}
