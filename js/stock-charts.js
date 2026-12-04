/* ============================================================
   stock-charts.js — 个股详情里的日 K / 分时图表组件
   ============================================================ */

import { el } from './ui.js';
import { drawKline, drawMinuteLine } from './charts.js';
import { klineDisplayQuality } from './api.js';

export function createStockCharts(opt = {}) {
  const root = el('div', { class: 'stock-charts' });
  const tabs = el('div', { class: 'chart-tabs', role: 'tablist', 'aria-label': '走势周期' });
  const dailyPanel = el('div', { class: 'stock-chart-panel', role: 'tabpanel' });
  const minutePanel = el('div', {
    class: 'stock-chart-panel',
    role: 'tabpanel',
    style: { display: 'none' },
  });
  const dailyButton = el('button', {
    class: 'chart-tab active',
    type: 'button',
    role: 'tab',
    'aria-selected': 'true',
    text: '日K',
  });
  const minuteButton = el('button', {
    class: 'chart-tab',
    type: 'button',
    role: 'tab',
    'aria-selected': 'false',
    text: '分时',
  });
  const minuteCanvas = el('canvas', { class: 'minute-chart' });
  const dailyCanvas = el('canvas', { class: 'daily-chart' });
  const dailyStatus = el('div', {
    class: 'chart-status',
    role: 'status',
    'aria-live': 'polite',
  });
  const refreshDailyButton = el('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    text: '刷新日K',
  });
  const minuteStatus = el('div', {
    class: 'chart-status',
    role: 'status',
    text: '正在获取最新分时…',
  });
  const refreshButton = el('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    text: '刷新分时',
  });

  let minuteKline = null;
  let dailyKline = opt.dailyKline || null;
  let dailyRange = 60;
  let refreshingDaily = false;
  let refreshing = false;
  let disposed = false;

  const drawDaily = () => {
    if (!dailyKline || !dailyPanel.isConnected) return;
    const bars = dailyRange;
    try {
      drawKline(dailyCanvas, dailyKline, { bars, height: 230 });
      const visible = Math.min(bars, dailyKline.n);
      const start = dailyKline.n - visible;
      dailyStatus.textContent =
        `显示 ${visible}/${dailyKline.n} 根 · ${dailyKline.dates[start]} 至 ${dailyKline.dates[dailyKline.n - 1]}`;
    } catch (e) {
      dailyStatus.textContent = `日 K 绘制失败：${e && e.message ? e.message : String(e)}`;
      console.error('绘制日 K 图失败', e);
    }
  };

  const rangeButtons = [];
  for (const range of [
    { value: 30, label: '30 根' },
    { value: 60, label: '60 根' },
  ]) {
    const button = el('button', {
      class: 'chart-range-btn' + (Number(range.value) === dailyRange ? ' active' : ''),
      type: 'button',
      'aria-pressed': String(Number(range.value) === dailyRange),
      text: range.label,
      onclick: () => {
        dailyRange = Number(range.value);
        for (const item of rangeButtons) {
          const active = item === button;
          item.classList.toggle('active', active);
          item.setAttribute('aria-pressed', String(active));
        }
        drawDaily();
      },
    });
    rangeButtons.push(button);
  }

  const refreshDaily = async () => {
    if (refreshingDaily || disposed || !root.isConnected || !opt.loadDaily) return;
    refreshingDaily = true;
    refreshDailyButton.disabled = true;
    dailyStatus.textContent = '正在获取日 K 数据…';
    try {
      const next = await opt.loadDaily();
      const quality = klineDisplayQuality(next);
      if (!quality.ok) throw new Error(`数据质量检查未通过：${quality.reason}`);
      dailyKline = next;
      drawDaily();
    } catch (e) {
      const attempts = e && Number.isFinite(e.attempts) ? e.attempts : 0;
      const diagnostic = attempts
        ? `（${e.host || '接口'}已尝试 ${attempts} 次${e.fallbackAttempted ? '，并尝试备用方式' : ''}）`
        : '';
      dailyStatus.textContent =
        `日 K 刷新失败：${e && e.message ? e.message : String(e)}${diagnostic}${dailyKline ? '；仍显示当前图表' : '；请稍后重试'}`;
    } finally {
      refreshingDaily = false;
      refreshDailyButton.disabled = false;
    }
  };
  refreshDailyButton.addEventListener('click', refreshDaily);

  const drawMinute = () => {
    if (!minuteKline || !minutePanel.isConnected) return;
    try {
      drawMinuteLine(minuteCanvas, minuteKline, {
        bars: 240,
        height: 190,
        prevClose: opt.prevClose,
      });
    } catch (e) {
      console.error('绘制分时图失败', e);
    }
  };

  const selectChart = (period) => {
    const minute = period === 'minute';
    dailyPanel.style.display = minute ? 'none' : '';
    minutePanel.style.display = minute ? '' : 'none';
    dailyButton.classList.toggle('active', !minute);
    minuteButton.classList.toggle('active', minute);
    dailyButton.setAttribute('aria-selected', String(!minute));
    minuteButton.setAttribute('aria-selected', String(minute));
    if (minute) drawMinute();
  };
  dailyButton.addEventListener('click', () => selectChart('daily'));
  minuteButton.addEventListener('click', () => selectChart('minute'));
  tabs.append(dailyButton, minuteButton);

  const rangeControl = el('div', {
    class: 'chart-range',
    role: 'group',
    'aria-label': '日 K 显示范围',
  }, rangeButtons);
  dailyPanel.append(
    el('div', { class: 'chart-caption' }, [
      el('span', { text: '日 K 线 · MA5 / MA20' }),
      refreshDailyButton,
    ]),
    rangeControl,
    el('div', { class: 'chart-box' }, [dailyCanvas]),
    dailyStatus,
  );
  if (dailyKline && dailyKline.n) {
    dailyStatus.textContent = '日 K 数据已就绪';
    requestAnimationFrame(drawDaily);
  } else {
    dailyStatus.textContent = opt.dailyError || '暂无日 K 数据，点击「刷新日K」获取';
  }

  const refresh = async () => {
    if (refreshing || disposed || !root.isConnected) return;
    refreshing = true;
    refreshButton.disabled = true;
    minuteStatus.textContent = minuteKline ? '正在更新分时…' : '正在获取最新分时…';
    try {
      const result = await opt.loadMinute();
      if (!result || !result.n || !result.dates) throw new Error('分钟 K 线数据为空');
      minuteKline = result;
      if (!minutePanel.isConnected) return;
      minuteStatus.textContent =
        `更新于 ${new Date().toLocaleTimeString('zh-CN')} · 最新 ${minuteKline.dates[minuteKline.n - 1]}`;
      if (minutePanel.style.display !== 'none') drawMinute();
    } catch (e) {
      if (minutePanel.isConnected) {
        minuteStatus.textContent =
          `分时加载失败：${e && e.message ? e.message : String(e)}，可点击「刷新分时」重试`;
      }
    } finally {
      refreshing = false;
      refreshButton.disabled = false;
    }
  };
  refreshButton.addEventListener('click', refresh);

  minutePanel.append(
    el('div', { class: 'chart-caption' }, [
      el('span', { text: '1 分钟走势 · 盘中约每分钟自动更新' }),
      refreshButton,
    ]),
    minuteStatus,
    el('div', { class: 'chart-box' }, [minuteCanvas]),
  );
  root.append(tabs, dailyPanel, minutePanel);

  const timer = setInterval(() => {
    if (disposed) return;
    if (!root.isConnected) {
      dispose();
      return;
    }
    if (!opt.canAutoRefresh || opt.canAutoRefresh()) refresh();
  }, opt.refreshIntervalMs || 60000);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
  };

  return {
    element: root,
    refresh,
    refreshDaily,
    dispose,
  };
}
