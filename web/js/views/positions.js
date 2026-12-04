/* ============================================================
   views/positions.js — Tab 4 持仓：模拟盘记录 + 盈亏跟踪 + 止损止盈提醒
   ============================================================ */

import {
  el, esc, fmtPctRaw, fmtMoney, fmtInt, updown, skeletonCards,
  emptyState, errorBox, openSheet, closeSheet, toast, copyText, fmtPct,
} from '../ui.js';
import { positionPnl, sellFee } from '../plan.js';
import {
  positionsLoadAll, positionAdd, positionUpdate, positionRemove, snapshotLoadAll,
} from '../store.js';
import { normalizeStock } from '../universe.js';

const renderVersions = new WeakMap();

/** 按股票名称联想匹配，精确名称与代码优先。 */
export function findStockMatches(query, catalog) {
  const term = String(query || '').trim().toLocaleLowerCase();
  if (!term) return [];
  return (catalog || [])
    .filter((stock) => stock.name.toLocaleLowerCase().includes(term) || stock.code === term)
    .sort((a, b) => {
      const aExact = a.name.toLocaleLowerCase() === term ? 0 : a.code === term ? 1 : 2;
      const bExact = b.name.toLocaleLowerCase() === term ? 0 : b.code === term ? 1 : 2;
      return aExact - bExact || a.name.localeCompare(b.name) || a.code.localeCompare(b.code);
    })
    .slice(0, 8);
}

/** 从计划一键导入持仓 */
async function importFromPlan(result) {
  const plan = result.plan;
  if (!plan || !plan.items.length) { toast('今日无推荐可导入'); return; }
  let n = 0;
  for (const it of plan.items) {
    await positionAdd({
      code: it.code,
      name: it.name,
      shares: it.shares,
      cost: it.bid,
      stop: it.stop,
      tp1: it.tp1,
      tp2: it.tp2,
      date: result.dateStr,
      source: 'plan',
      mainNames: it.mainNames || [],
    });
    n++;
  }
  toast(`已导入 ${n} 只到模拟持仓`);
}

/** 合并行情快照、当前计划与已有持仓，形成可搜索的股票列表。 */
function buildStockCatalog(snapshotRows, result, positions) {
  const stocks = new Map();
  const add = (source) => {
    if (!source) return;
    const code = String(source.code || source.f12 || '').trim();
    const name = String(source.name || source.f14 || '').trim();
    if (!code || !name) return;
    const price = Number.isFinite(source.price) ? source.price : Number(source.f2);
    const previous = stocks.get(code);
    stocks.set(code, {
      code,
      name,
      price: Number.isFinite(price) && price > 0
        ? price
        : previous && previous.price,
    });
  };

  for (const row of snapshotRows || []) {
    add(row && row.f12 ? normalizeStock(row) : row);
  }
  for (const stock of (result && result.scored) || []) add(stock);
  for (const stock of (result && result.picks) || []) add(stock);
  for (const item of (result && result.plan && result.plan.items) || []) add(item);
  for (const board of (result && result.mainlineStocks) || []) {
    for (const stock of board.stocks || []) add(stock);
  }
  for (const position of positions || []) add(position);
  return [...stocks.values()];
}

/** 手动新增持仓弹层 */
async function showAddPosition(ctx, positions) {
  const snapshotRows = ctx.state && Array.isArray(ctx.state.rows)
    ? ctx.state.rows
    : await snapshotLoadAll();
  const catalog = buildStockCatalog(snapshotRows, ctx.result, positions);
  const quotes = ctx.quotes || new Map();
  const node = el('div');
  node.append(el('div', { class: 'sheet-title', text: '新增持仓' }));

  const fields = {};
  const mk = (label, key, placeholder, type = 'text') => {
    const input = el('input', {
      class: 'input',
      type,
      placeholder,
      inputmode: type === 'number' ? 'decimal' : 'text',
    });
    fields[key] = input;
    return el('div', { class: 'field' }, [
      el('label', { text: label }),
      input,
    ]);
  };

  node.append(mk('股票名称', 'name', '输入名称，如 贵州茅台'));
  const suggestions = el('div', { class: 'stock-suggestions', hidden: true });
  node.append(suggestions);
  const matchStatus = el('div', {
    class: 'stock-match-status',
    text: '输入股票名称，选择匹配结果后自动关联代码。',
  });
  node.append(matchStatus);

  node.append(mk('买入价（默认现价，可修改）', 'cost', '如 11.50', 'number'));
  node.append(mk('股数', 'shares', '如 500', 'number'));
  node.append(mk('止损价（可空）', 'stop', '如 10.93', 'number'));
  node.append(mk('止盈价（可空）', 'tp1', '如 12.19', 'number'));

  let selectedStock = null;
  let costWasEdited = false;
  const setSelectedStock = (stock) => {
    selectedStock = stock;
    fields.name.value = stock.name;
    suggestions.hidden = true;
    const quote = quotes.get(stock.code);
    const quotePrice = quote && Number.isFinite(quote.f2) && quote.f2 > 0
      ? quote.f2
      : stock.price;
    if (!costWasEdited && Number.isFinite(quotePrice) && quotePrice > 0) {
      fields.cost.value = quotePrice.toFixed(2);
    }
    matchStatus.className = 'stock-match-status is-linked';
    matchStatus.textContent = `${stock.name} · ${stock.code}` +
      (Number.isFinite(quotePrice) && quotePrice > 0
        ? ` · 现价参考 ${quotePrice.toFixed(2)}`
        : ' · 暂无行情，买入价请手动填写');
  };
  const renderMatches = () => {
    selectedStock = null;
    suggestions.innerHTML = '';
    const query = fields.name.value.trim();
    const matches = findStockMatches(query, catalog);
    const exact = matches.filter((stock) => stock.name === query);
    if (exact.length === 1) {
      setSelectedStock(exact[0]);
      return;
    }
    if (!query) {
      suggestions.hidden = true;
      matchStatus.className = 'stock-match-status';
      matchStatus.textContent = '输入股票名称，选择匹配结果后自动关联代码。';
      return;
    }
    if (!matches.length) {
      suggestions.hidden = true;
      matchStatus.className = 'stock-match-status';
      matchStatus.textContent = '没有匹配股票；请检查名称或先刷新行情快照。';
      return;
    }
    suggestions.hidden = false;
    matchStatus.className = 'stock-match-status';
    matchStatus.textContent = '请选择对应股票；名称相同的股票会同时列出代码。';
    for (const stock of matches) {
      const quote = quotes.get(stock.code);
      const price = quote && Number.isFinite(quote.f2) && quote.f2 > 0
        ? quote.f2
        : stock.price;
      suggestions.append(el('button', {
        class: 'stock-suggestion',
        type: 'button',
        onclick: () => setSelectedStock(stock),
      }, [
        el('span', { class: 'stock-suggestion-name', text: stock.name }),
        el('span', {
          class: 'stock-suggestion-meta',
          text: `${stock.code}${Number.isFinite(price) && price > 0 ? ` · ${price.toFixed(2)}` : ''}`,
        }),
      ]));
    }
  };
  fields.name.addEventListener('input', renderMatches);
  fields.name.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const matches = findStockMatches(fields.name.value, catalog);
    const exact = matches.filter((stock) => stock.name === fields.name.value.trim());
    if (exact.length === 1) setSelectedStock(exact[0]);
    else if (matches.length === 1) setSelectedStock(matches[0]);
  });
  fields.cost.addEventListener('input', () => { costWasEdited = true; });

  node.append(el('div', { class: 'pick-actions mt14' }, [
    el('button', {
      class: 'btn btn-primary btn-sm',
      text: '保存',
      onclick: async () => {
        if (!selectedStock) { toast('请先输入并选择匹配的股票名称'); return; }
        const cost = parseFloat(fields.cost.value);
        const shares = parseInt(fields.shares.value, 10);
        if (!(cost > 0) || !(shares > 0)) { toast('请填写正确的买入价与股数'); return; }
        const id = await positionAdd({
          code: selectedStock.code,
          name: selectedStock.name,
          cost, shares,
          stop: parseFloat(fields.stop.value) || null,
          tp1: parseFloat(fields.tp1.value) || null,
          date: new Date().toISOString().slice(0, 10),
          source: 'manual',
        });
        if (id == null) { toast('保存失败，请检查本地持仓存储后重试'); return; }
        closeSheet();
        toast('已添加');
        if (ctx.onChanged) ctx.onChanged();
      },
    }),
    el('button', {
      class: 'btn btn-ghost btn-sm',
      text: '取消',
      onclick: closeSheet,
    }),
  ]));

  openSheet(node);
}

/** 单条持仓卡 */
function positionCard(pos, price, onChanged) {
  const pnl = positionPnl(pos, price);
  const cost = Number(pos.cost);
  const shares = Number(pos.shares);
  const costText = Number.isFinite(cost) && cost > 0 ? cost.toFixed(2) : '--';
  const sharesText = Number.isFinite(shares) && shares > 0 ? fmtInt(shares) : '--';
  const card = el('div', { class: 'card position-card' });

  card.append(el('div', { class: 'row-between' }, [
    el('div', {}, [
      el('div', { class: 'pick-name' }, [
        el('span', { class: 'nm', style: { fontSize: '15px' }, text: pos.name }),
        el('span', { class: 'cd', text: pos.code }),
      ]),
      el('div', { class: 'dim tiny mt6', text: `成本 ${costText} × ${sharesText} 股` }),
    ]),
    el('div', { style: { textAlign: 'right' } }, [
      el('div', {
        class: 'mono ' + (pnl ? (pnl.pnl >= 0 ? 'up' : 'down') : 'flat'),
        style: { fontSize: '17px', fontWeight: '800' },
        text: pnl ? (pnl.pnl >= 0 ? '+' : '') + fmtInt(pnl.pnl) : '--',
      }),
      el('div', {
        class: 'mono tiny ' + (pnl ? (pnl.pnl >= 0 ? 'up' : 'down') : 'flat'),
        text: pnl ? fmtPctRaw(pnl.pnlPct) : '--',
      }),
    ]),
  ]));

  if (pnl && pnl.advice) {
    card.append(el('div', {
      class: 'err-box mt10',
      style: { marginBottom: '0', background: pnl.hitStop ? 'var(--down-bg)' : 'var(--amber-bg)', borderColor: 'transparent' },
      html: `<b>提醒：</b>${esc(pnl.advice)}（现价 ${pnl.price.toFixed(2)}）`,
    }));
  }

  const grid = el('div', { class: 'pick-grid' });
  const rows = [
    ['现价', pnl ? pnl.price.toFixed(2) : '--'],
    ['市值', pnl ? fmtInt(pnl.amount) : '--'],
    ['止损', pos.stop ? pos.stop.toFixed(2) : '未设'],
    ['止盈①', pos.tp1 ? pos.tp1.toFixed(2) : '未设'],
  ];
  for (const [k, v] of rows) {
    grid.append(el('div', { class: 'pg-item' }, [
      el('span', { class: 'k', text: k }),
      el('span', { class: 'v mono', text: v }),
    ]));
  }
  card.append(grid);

  card.append(el('div', { class: 'pick-actions' }, [
    el('button', {
      class: 'btn btn-ghost btn-sm',
      text: '卖出',
      onclick: async () => {
        const amount = pos.shares * (price || pos.cost);
        const fee = sellFee(amount);
        const p = (price || pos.cost) - pos.cost;
        const txt = `【卖出】${pos.name} ${pos.code}\n` +
          `价格 ${(price || pos.cost).toFixed(2)} × ${pos.shares} 股\n` +
          `成交额 ${fmtInt(amount)} 元，费用约 ${fee.total.toFixed(2)} 元\n` +
          `盈亏 ${(p * pos.shares - fee.total >= 0 ? '+' : '') + fmtInt(p * pos.shares - fee.total)} 元`;
        const ok = await copyText(txt);
        toast(ok ? '卖出清单已复制' : '复制失败');
      },
    }),
    el('button', {
      class: 'btn btn-ghost btn-sm',
      text: '删除',
      onclick: async () => {
        await positionRemove(pos.id);
        toast('已删除');
        if (onChanged) onChanged();
      },
    }),
  ]));

  return card;
}

/**
 * 渲染持仓 Tab
 * @param {HTMLElement} root
 * @param {object} ctx { result, positions, quotes, loading, onReload, onChanged }
 */
export async function renderPositions(root, ctx) {
  const renderVersion = (renderVersions.get(root) || 0) + 1;
  renderVersions.set(root, renderVersion);
  root.innerHTML = '';

  let positions = [];
  try {
    positions = await positionsLoadAll();
  } catch (e) {
    positions = [];
  }
  if (renderVersions.get(root) !== renderVersion) return;

  const quotes = ctx.quotes || new Map();
  const priceOf = (code) => {
    const q = quotes.get(String(code));
    if (!q) return null;
    const price = Number(q.f2);
    return Number.isFinite(price) && price > 0 ? price : null;
  };

  // 顶部操作
  const head = el('div', { class: 'row-between positions-header' });
  head.append(el('div', {
    class: 'sec-title',
    style: { margin: '0' },
    text: `模拟持仓（${positions.length}）`,
  }));

  const btnWrap = el('div', { class: 'row' });
  btnWrap.append(el('button', {
    class: 'btn btn-primary btn-sm',
    text: '+ 新增',
    onclick: () => {
      showAddPosition(ctx, positions).catch((error) => {
        toast('股票列表加载失败：' + (error && error.message ? error.message : String(error)));
      });
    },
  }));
  if (ctx.result && ctx.result.plan && ctx.result.plan.items.length) {
    btnWrap.append(el('button', {
      class: 'btn btn-ghost btn-sm',
      text: '导入今日计划',
      onclick: async () => {
        await importFromPlan(ctx.result);
        if (ctx.onChanged) ctx.onChanged();
      },
    }));
  }
  head.append(btnWrap);
  root.append(head);

  if (!positions.length) {
    root.append(el('div', { class: 'card' }, [
      emptyState('还没有持仓记录。可以从今日计划一键导入，或手动添加。'),
    ]));
  } else {
    // 汇总
    let totalCost = 0;
    let totalValue = 0;
    let hasAllQuotes = true;
    for (const p of positions) {
      totalCost += p.cost * p.shares;
      const price = priceOf(p.code);
      if (price === null) {
        hasAllQuotes = false;
        continue;
      }
      totalValue += price * p.shares;
    }
    const totalPnl = hasAllQuotes ? totalValue - totalCost : null;
    const totalPnlPct = totalPnl !== null && totalCost > 0 ? (totalPnl / totalCost) * 100 : null;
    const pnlClass = totalPnl === null ? 'flat' : totalPnl >= 0 ? 'up' : 'down';

    const summary = el('div', { class: 'card positions-summary' });
    summary.append(el('div', { class: 'stats' }, [
      el('div', { class: 'stat' }, [
        el('div', { class: 'k', text: '总成本' }),
        el('div', { class: 'v small', text: fmtInt(totalCost) }),
      ]),
      el('div', { class: 'stat' }, [
        el('div', { class: 'k', text: '总市值' }),
        el('div', { class: 'v small', text: hasAllQuotes ? fmtInt(totalValue) : '--' }),
      ]),
      el('div', { class: 'stat' }, [
        el('div', { class: 'k', text: '浮动盈亏' }),
        el('div', { class: 'v small ' + pnlClass, text: totalPnl === null ? '--' : (totalPnl >= 0 ? '+' : '') + fmtInt(totalPnl) }),
      ]),
      el('div', { class: 'stat' }, [
        el('div', { class: 'k', text: '盈亏比例' }),
        el('div', { class: 'v small ' + pnlClass, text: totalPnlPct === null ? '--' : fmtPctRaw(totalPnlPct) }),
      ]),
    ]));
    root.append(summary);

    for (const p of positions) {
      root.append(positionCard(p, priceOf(p.code), ctx.onChanged));
    }
  }

  root.append(el('div', {
    class: 'disclaimer',
    html: '<b>说明：</b>此处为本地模拟盘，仅记录你的买入成本并跟踪盈亏，<b>不会真的下单</b>。' +
      '目的是帮你验证策略、复盘纪律。实际成交以券商账户为准。',
  }));
}
