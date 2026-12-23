/* ============================================================
   views/today.js — Tab 1 今日：大盘环境 + 档位建议 + 今日计划摘要
   ============================================================ */

import {
  el, esc, fmtPctRaw, fmtMoney, fmtInt, updown, skeletonCards,
  emptyState, errorBox, openSheet, copyText, toast,
} from '../ui.js';
import { drawDimBars, drawKline } from '../charts.js';
import { buildCopyText } from '../plan.js';
import { TAIL_WINDOW_TEXT } from '../constants.js';

/** 数据来源展示名：主源东方财富，降级时显示腾讯备用源 */
function dataSourceLabel(result) {
  return result && result.dataSource === 'tencent' ? '腾讯行情（备用源）' : '东方财富';
}

const IDX_NAMES = {
  '000001': '上证指数',
  '399001': '深证成指',
  '399006': '创业板指',
  '000688': '科创50',
  '399905': '中证500',
};

/** 渲染大盘指数卡片 */
function renderIndexes(indexes) {
  const cells = [];
  const order = ['000001', '399001', '399006'];
  for (const code of order) {
    const it = (indexes || []).find((x) => String(x.f12) === code);
    if (!it) continue;
    const chg = typeof it.f3 === 'number' ? it.f3 : NaN;
    cells.push(el('div', { class: 'idx-cell' }, [
      el('div', { class: 'n', text: IDX_NAMES[code] || code }),
      el('div', { class: 'v ' + updown(chg), text: isFinite(it.f2) ? it.f2.toFixed(2) : '--' }),
      el('div', { class: 'c ' + updown(chg), text: fmtPctRaw(chg) }),
    ]));
  }
  if (!cells.length) return null;
  return el('div', { class: 'mkt-idx' }, cells);
}

/** 大盘卡 */
function renderMarketCard(result, indexes) {
  const m = result.market;
  const lv = m.level;

  const card = el('div', { class: 'card today-market' });

  card.append(el('div', { class: 'mkt-top' }, [
    el('div', {}, [
      el('div', { class: 'card-sub', text: '大盘环境评分' }),
      el('div', { class: 'mkt-score' }, [
        /* 评分是「环境强弱」而非涨跌，用档位色避免与红涨绿跌语义混淆 */
        el('span', { class: 'num', style: { color: lv.color }, text: m.score.toFixed(1) }),
        el('span', { class: 'unit', text: '/100' }),
      ]),
    ]),
    el('div', { class: 'mkt-level' }, [
      el('div', { class: 'lv', style: { color: lv.color }, text: lv.name }),
      el('div', { class: 'pos', text: `建议仓位 ${(lv.position * 100).toFixed(0)}%` }),
    ]),
  ]));

  // 四维条形
  const dimsNode = el('div', { class: 'dims' });
  for (const k of ['trend', 'breadth', 'sentiment', 'volume']) {
    const d = m.dims[k];
    const pct = Math.max(0, Math.min(100, d.score));
    const color = pct >= 70 ? 'var(--up)' : pct >= 50 ? 'var(--blue)'
      : pct >= 30 ? 'var(--amber)' : 'var(--down)';
    dimsNode.append(el('div', { class: 'dim-row' }, [
      el('div', { class: 'dim-name', text: d.name }),
      el('div', { class: 'dim-bar' }, [
        el('div', { class: 'dim-fill', style: { width: pct + '%', background: color } }),
      ]),
      el('div', { class: 'dim-val', text: pct.toFixed(0) }),
    ]));
  }
  card.append(dimsNode);

  const idxNode = renderIndexes(indexes);
  if (idxNode) card.append(idxNode);

  // 一句话解读
  const b = m.dims.breadth.detail;
  const parts = [];
  if (b && b.total) {
    parts.push(`全市场 ${b.up} 涨 / ${b.dn} 跌（上涨占比 ${(b.ratio * 100).toFixed(0)}%）`);
  }
  if (b && (b.limitUp || b.limitDown)) {
    parts.push(`涨停 ${b.limitUp} / 跌停 ${b.limitDown}`);
  }
  if (parts.length) {
    card.append(el('div', {
      class: 'card-sub mt10',
      style: { lineHeight: '1.6' },
      text: parts.join(' · '),
    }));
  }

  return card;
}

/** 档位建议卡 */
function renderAdvice(result) {
  const lv = result.level;
  const plan = result.plan;
  const card = el('div', { class: 'card today-advice' });

  // poolStats 从 IndexedDB 恢复后 output getter 会丢失，这里做一次兜底推导，
  // 避免首屏出现「候选标的 -- 只」。
  const ps = result.poolStats || {};
  const poolOut = Number.isFinite(ps.output)
    ? ps.output
    : (Array.isArray(ps.steps) && ps.steps.length
      ? Number(ps.steps[ps.steps.length - 1].remain) || 0
      : Number(ps.input) || 0);

  card.append(el('div', { class: 'card-hd' }, [
    el('div', { class: 'card-title', text: '今日操作建议' }),
    el('div', { class: 'badge ' + lv.badge }, [
      el('span', { class: 'dot' }),
      el('span', { text: lv.name }),
    ]),
  ]));

  const stats = el('div', { class: 'stats' }, [
    el('div', { class: 'stat' }, [
      el('div', { class: 'k', text: '建议仓位' }),
      el('div', { class: 'v accent', text: (lv.position * 100).toFixed(0) + '%' }),
      el('div', { class: 's', text: fmtInt(result.capital * lv.position) + ' 元' }),
    ]),
    el('div', { class: 'stat' }, [
      el('div', { class: 'k', text: '推荐只数' }),
      el('div', { class: 'v', text: String(plan.items.length || lv.picks) }),
      el('div', { class: 's', text: `单只约 ${fmtInt(plan.perStockBudget || 0)} 元` }),
    ]),
    el('div', { class: 'stat' }, [
      el('div', { class: 'k', text: '计划买入' }),
      el('div', { class: 'v small accent', text: fmtInt(plan.totalAmount || 0) }),
      el('div', { class: 's', text: `剩余 ${fmtInt(plan.cashLeft || 0)} 元` }),
    ]),
    el('div', { class: 'stat' }, [
      el('div', { class: 'k', text: '候选标的' }),
      el('div', { class: 'v small', text: fmtInt(poolOut) + ' 只' }),
      el('div', { class: 's', text: `${result.strategyName || '策略'} · 过主线 ${result.qualifiedCount} 只` }),
    ]),
  ]);
  card.append(stats);

  card.append(el('div', {
    class: 'disclaimer mt14',
    html: `<b>操作节奏：</b>${esc(lv.advice)}<br>` +
      `<b>买入时点：</b>${TAIL_WINDOW_TEXT} 挂单（收盘集合竞价前），价格可挂高 0.5%~1% 确保成交；涨停排板单在封板后尽早按涨停价挂单。<br>` +
      `<b>止损纪律：</b>跌破止损价无条件离场，不加仓不摊平。`,
  }));

  return card;
}

/** 今日计划摘要（带复制按钮） */
function renderPlanSummary(result, stale = false) {
  const plan = result.plan;
  if (!plan.items || !plan.items.length) {
    return el('div', { class: 'card today-plan' }, [
      el('div', { class: 'card-title mb0', text: '今日买入计划' }),
      emptyState('当前无符合条件的标的（可能市场过弱或数据未加载）'),
    ]);
  }

  const card = el('div', { class: 'card today-plan' });
  card.append(el('div', { class: 'card-hd' }, [
    el('div', { class: 'card-title', text: '今日买入计划' }),
    el('div', { class: 'card-sub', text: `合计 ${fmtInt(plan.totalAmount)} 元` }),
  ]));

  const tbl = el('table', { class: 'tbl' });
  tbl.append(el('thead', {}, [el('tr', {}, [
    el('th', { text: '股票' }),
    el('th', { text: '委托价' }),
    el('th', { text: '股数' }),
    el('th', { text: '止损' }),
    el('th', { text: '止盈' }),
  ])]));

  const tbody = el('tbody');
  plan.items.forEach((it) => {
    tbody.append(el('tr', {
      onclick: () => {
        document.dispatchEvent(new CustomEvent('open-stock', { detail: { code: it.code } }));
      },
    }, [
      el('td', {}, [
        el('div', { class: 'nm', text: it.name }),
        el('div', { class: 'cd', text: it.code }),
      ]),
      el('td', { class: 'mono', text: it.bid.toFixed(2) }),
      el('td', { class: 'mono', text: String(it.shares) }),
      el('td', { class: 'mono down', text: it.stop.toFixed(2) }),
      el('td', { class: 'mono up', text: it.tp1.toFixed(2) }),
    ]));
  });
  tbl.append(tbody);
  card.append(tbl);

  card.append(el('div', { class: 'pick-actions' }, [
    el('button', {
      class: 'btn btn-primary btn-sm',
      text: stale ? '刷新成功后可复制清单' : '复制下单清单',
      disabled: stale ? 'disabled' : null,
      title: stale ? '行情刷新失败，请先成功刷新数据' : null,
      onclick: async () => {
        const txt = buildCopyText(plan, {
          date: result.dateStr,
          levelName: result.level.name,
          score: result.market.score,
        });
        const ok = await copyText(txt);
        toast(ok ? '已复制，可直接对照下单' : '复制失败，请手动选择');
        if (!ok) openSheet(el('pre', { class: 'code-block', text: txt }));
      },
    }),
    el('button', {
      class: 'btn btn-ghost btn-sm',
      text: '查看全部',
      onclick: () => document.dispatchEvent(new CustomEvent('switch-tab', { detail: { tab: 'picks' } })),
    }),
  ]));

  return card;
}

/** 主线速览 */
function renderMainlineBrief(result) {
  const top = (result.ml && result.ml.top) || [];
  if (!top.length) return null;
  const stocksByBoard = new Map(
    (result.mainlineStocks || []).map((item) => [item.name, item.stocks || []]),
  );

  const card = el('div', { class: 'card today-mainline' });
  card.append(el('div', { class: 'card-hd' }, [
    el('div', { class: 'card-title', text: '近一周主线（Top 6）' }),
    el('div', { class: 'card-sub', text: '按 5 日强度 · 换手率前 5 股' }),
  ]));

  const list = el('div');
  top.slice(0, 6).forEach((b, i) => {
    const stocks = stocksByBoard.get(b.name) || [];
    const stockItems = stocks.length
      ? stocks.map((stock) => el('button', {
        class: 'today-mainline-stock',
        type: 'button',
        title: `${stock.name}（${stock.code}）`,
        'aria-label': `查看${stock.name}（${stock.code}），今日涨幅${fmtPctRaw(stock.chgPct)}`,
        onclick: () => document.dispatchEvent(new CustomEvent('open-stock', {
          detail: { code: stock.code },
        })),
      }, [
        el('span', { class: 'today-mainline-stock-name', text: stock.name }),
        el('span', {
          class: 'today-mainline-stock-change ' + (stock.chgPct > 0 ? 'up' : stock.chgPct < 0 ? 'down' : 'flat'),
          text: fmtPctRaw(stock.chgPct),
        }),
      ]))
      : [el('span', {
        class: 'today-mainline-stock-empty',
        text: '暂无成分股快照，刷新数据后显示',
      })];
    list.append(el('div', { class: 'ml-row hot' }, [
      el('div', { class: 'ml-rank', text: String(i + 1) }),
      el('div', { class: 'ml-body' }, [
        el('div', { class: 'ml-name', text: b.name }),
        el('div', { class: 'ml-meta' }, [
          el('span', { text: `今日 ${fmtPctRaw(b.f3)}` }),
          el('span', { text: `5日 ${fmtPctRaw(b.f109)}` }),
        ]),
        el('div', { class: 'today-mainline-stocks' }, stockItems),
      ]),
      el('div', { class: 'ml-score', text: b.score.toFixed(1) }),
    ]));
  });
  card.append(list);

  card.append(el('button', {
    class: 'btn btn-ghost btn-sm mt10',
    text: '查看主线全景',
    onclick: () => document.dispatchEvent(new CustomEvent('switch-tab', { detail: { tab: 'mainline' } })),
  }));

  return card;
}

/**
 * 渲染今日 Tab
 * @param {HTMLElement} root
 * @param {object} ctx { result, indexes, loading, error, onReload }
 */
export function renderToday(root, ctx) {
  root.innerHTML = '';

  if (ctx.loading) {
    root.append(skeletonCards(3));
    return;
  }

  if (ctx.error && !ctx.result) {
    root.append(errorBox(ctx.error, ctx.onReload));
    return;
  }

  const r = ctx.result;
  if (!r) {
    root.append(emptyState('还没有数据，点右上角刷新或下拉刷新', '立即加载', ctx.onReload));
    return;
  }

  if (ctx.error) {
    root.append(el('div', {
      class: 'err-box today-error',
      text: `${ctx.error} 当前仍显示上次数据；刷新成功前请勿使用旧买入计划，复制下单清单已停用。`,
    }));
  }

  root.append(renderMarketCard(r, ctx.indexes));
  root.append(renderAdvice(r));
  root.append(renderPlanSummary(r, !!ctx.error));

  const ml = renderMainlineBrief(r);
  if (ml) root.append(ml);

  const dataStatus = el('div', {
    class: 'today-data-status',
  }, [
    el('div', { class: 'center dim tiny today-updated' }),
    el('div', {
      class: 'today-data-notice',
      role: 'status',
      'aria-live': 'polite',
      hidden: 'hidden',
    }),
  ]);
  root.append(dataStatus);
  updateTodayDataStatus(root, r, ctx.phase || 'closed');
}

const STALE_AFTER_MS = 5 * 60 * 1000;
const PHASE_LABELS = {
  pre: '盘前',
  auction: '集合竞价时段',
  lunch: '午间休市',
  closed: '已收盘',
  weekend: '周末休市',
  unconfirmed: '交易状态未确认',
};

/** 把行情时间与当前交易时段转成可展示状态。 */
export function getTodayDataStatus(result, phase, now = Date.now()) {
  const rawTimestamp = result && (result.refreshedAt || result.loadedAt);
  const timestamp = typeof rawTimestamp === 'number' ? rawTimestamp : Date.parse(rawTimestamp);
  const hasTimestamp = Number.isFinite(timestamp) && timestamp > 0;
  const ageMs = hasTimestamp ? Math.max(0, now - timestamp) : Infinity;
  const isTrading = ['morning', 'afternoon', 'tail'].includes(phase);
  const stale = isTrading && ageMs > STALE_AFTER_MS;
  const time = hasTimestamp
    ? new Date(timestamp).toLocaleTimeString('zh-CN')
    : '时间未知';
  let notice = '';
  let noticeType = '';

  if (!hasTimestamp) {
    notice = '无法确认行情更新时间，请刷新数据后再参考计划。';
    noticeType = 'warning';
  } else if (stale) {
    notice = `行情已超过 5 分钟未更新（最后更新 ${time}），请刷新确认后再参考计划。`;
    noticeType = 'warning';
  } else if (phase === 'unconfirmed') {
    notice = '未能确认今日是否为交易日，行情可能不会持续更新；计划使用前请核对更新时间。';
    noticeType = 'info';
  } else if (!isTrading) {
    const phaseLabel = PHASE_LABELS[phase] || '非交易时段';
    notice = `当前为${phaseLabel}，行情不会持续更新；计划基于最近获取的数据，请核对更新时间。`;
    noticeType = 'info';
  }

  return {
    updatedText: `数据更新于 ${time} · 数据来源：${dataSourceLabel(result)}`,
    notice,
    noticeType,
    stale,
    ageMs,
  };
}

/** 每秒更新状态，不重绘今日页面或打断用户交互。 */
export function updateTodayDataStatus(root, result, phase, now = Date.now()) {
  const status = root && root.querySelector('.today-data-status');
  if (!status || !result) return;
  const state = getTodayDataStatus(result, phase, now);
  const updated = status.querySelector('.today-updated');
  const notice = status.querySelector('.today-data-notice');
  if (updated && updated.textContent !== state.updatedText) {
    updated.textContent = state.updatedText;
  }
  if (notice) {
    if (notice.textContent !== state.notice) notice.textContent = state.notice;
    if (notice.hidden !== !state.notice) notice.hidden = !state.notice;
    const noticeClass = 'today-data-notice'
      + (state.noticeType ? ` is-${state.noticeType}` : '');
    if (notice.className !== noticeClass) notice.className = noticeClass;
  }
  status.classList.toggle('is-stale', state.stale || state.noticeType === 'warning');
}
