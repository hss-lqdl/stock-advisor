#!/usr/bin/env node
/* ============================================================
   e2e-browser.mjs — 真浏览器端到端验收（用 puppeteer-core 驱动本机 Edge）

   为什么需要它：
     `msedge --headless --screenshot` 在本机沙箱下会被 crashpad 拦住
     （OpenProcess 拒绝访问 0x5 / "Multiple targets are not supported"），
     拿不到截图。改用 puppeteer-core 走 CDP 协议控制浏览器，可以正常出图。

   用法：
     node tools/e2e-browser.mjs                    # 固定行情样本，不依赖外网
     node tools/e2e-browser.mjs --live             # 真实联网抓数据（较慢）
     node tools/e2e-browser.mjs --out shots        # 截图输出目录

   输出：
     <out>/*.png      各 Tab 截图
     <out>/report.json 结构化结果（含 console 错误、页面异常、断言）

   依赖：tools/_e2e/node_modules/puppeteer-core（已安装，仅开发期使用，
         不进入交付物；交付的 App 本身零依赖）
   ============================================================ */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* puppeteer-core 装在 tools/_e2e 下，用 createRequire 定位 */
import { createRequire } from 'node:module';
const require = createRequire(path.join(__dirname, '_e2e', 'package.json'));
let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch (e) {
  console.error('缺少 puppeteer-core，请先执行：');
  console.error('  cd tools/_e2e && npm install puppeteer-core');
  process.exit(1);
}

/* ---------------- 参数 ---------------- */

const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const argVal = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const BASE = argVal('--url', process.env.APP_URL || 'http://127.0.0.1:8765/');
const OUT = path.resolve(ROOT, argVal('--out', 'tools/_e2e/shots'));
const LIVE = has('--live');
const HEADFUL = has('--headful');
const WAIT_MS = Number(argVal('--wait', '9000'));
// 启动屏单独用更长的等待：E2E 每次都用全新 profile（无 IndexedDB 缓存），
// 首屏必须真的拉完「56 页全市场快照 + 1000+ 板块 + K 线」才能隐藏启动屏。
// 上游限流时这一段实测可超过 60s。该断言的目的是「启动屏不会永久卡住」，
// 不是「8 秒内出首屏」——后者要靠预热缓存，属于另一条验收路径。
const BOOT_WAIT_MS = Number(argVal('--boot-wait', '90000'));

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGE_PATHS.find((p) => fs.existsSync(p));
if (!edge) {
  console.error('找不到 Edge 可执行文件');
  process.exit(1);
}

/* ---------------- 断言收集 ---------------- */

const results = [];
function ok(name, cond, extra = '') {
  results.push({ name, pass: !!cond, extra });
  const mark = cond ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  console.log(`  ${mark} ${name}${extra ? '  \x1b[90m' + extra + '\x1b[0m' : ''}`);
  return !!cond;
}
function info(msg) {
  console.log(`    \x1b[90m· ${msg}\x1b[0m`);
}
function section(t) {
  console.log(`\n\x1b[36m── ${t} ──\x1b[0m`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MOCK_STOCKS = [{
  f2: 10,
  f3: 1.2,
  f5: 1000000,
  f6: 100000000,
  f8: 1.2,
  f9: 10,
  f10: 1.1,
  f12: '600000',
  f14: 'E2E样本股',
  f15: 10.1,
  f16: 9.9,
  f17: 10,
  f18: 9.9,
  f20: 100000000000,
  f21: 80000000000,
  f23: 1.2,
  f62: 1000000,
  f100: '银行',
  f103: '金融',
}];

const MOCK_BOARDS = [{
  f2: 1,
  f3: 0.2,
  f12: 'BK0001',
  f14: '银行',
  f62: 500000000,
  f104: 12,
  f105: 3,
  f109: 0.5,
  f160: 0.8,
}];

const MOCK_INDEXES = [
  { f12: '000001', f14: '上证指数', f2: 3200, f3: 0.4 },
  { f12: '399001', f14: '深证成指', f2: 10000, f3: 0.6 },
  { f12: '399006', f14: '创业板指', f2: 2000, f3: 0.8 },
];

function makeMockKlines(base = 3000, step = 2) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const pad = (value) => String(value).padStart(2, '0');
  return Array.from({ length: 80 }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() - 79 + i);
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const close = base + i * step;
    return `${day},${close - 1},${close},${close + 5},${close - 5},1000000,1000000000`;
  });
}

const MOCK_KLINES = makeMockKlines();
const MOCK_STOCK_KLINES = makeMockKlines(10, 0.02);
let mockedApiRequests = 0;

async function handleBrowserRequest(request) {
  const url = new URL(request.url());
  if (!url.hostname.endsWith('.eastmoney.com')) {
    await request.continue();
    return;
  }

  mockedApiRequests++;
  let data = {};
  if (url.hostname.startsWith('push2ex.')) {
    data = { tc: 0, pool: [] };
  } else if (url.pathname.endsWith('/api/qt/clist/get')) {
    const fs = url.searchParams.get('fs') || '';
    let rows = [];
    if (fs.startsWith('b:') || fs === 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23') {
      rows = MOCK_STOCKS;
    } else if (fs === 'm:90+t:2') {
      rows = MOCK_BOARDS;
    }
    data = { total: rows.length, diff: rows };
  } else if (url.pathname.endsWith('/api/qt/ulist.np/get')) {
    const secids = new Set((url.searchParams.get('secids') || '').split(','));
    const indexes = MOCK_INDEXES.filter((row) =>
      secids.has('1.' + row.f12) || secids.has('0.' + row.f12),
    );
    if (indexes.length) {
      data = { diff: indexes };
    } else {
      const codes = new Set([...secids].map((secid) => secid.split('.')[1]));
      data = { diff: MOCK_STOCKS.filter((row) => codes.has(row.f12)) };
    }
  } else if (url.pathname.endsWith('/api/qt/stock/kline/get')) {
    const secid = url.searchParams.get('secid');
    if (url.hostname.includes('push2his') && secid === '1.600000') {
      await request.respond({
        status: 503,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ error: 'mock HIS outage for fallback coverage' }),
      });
      return;
    }
    data = { klines: secid === '1.600000' ? MOCK_STOCK_KLINES : MOCK_KLINES };
  } else if (url.pathname.endsWith('/api/qt/stock/trends2/get')) {
    data = { trends: [] };
  }

  await request.respond({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' },
    body: JSON.stringify({ data }),
  });
}

/* ---------------- 主流程 ---------------- */

async function main() {
  await fsp.mkdir(OUT, { recursive: true });

  // 【必须每次都清空 profile】
  // profile 目录名是固定的，跨次运行会残留上一轮的 Service Worker 与 CacheStorage。
  // 一旦上一轮把旧版 js 缓存下来，这一轮页面就可能拿到旧代码——
  // 表现是「代码明明改了，页面却还是老样子」，极难排查（本次就踩到过）。
  const PROFILE = path.join(os.tmpdir(), 'stock-advisor-e2e-profile');
  try {
    fs.rmSync(PROFILE, { recursive: true, force: true });
  } catch (e) {
    info('清理旧 profile 失败（不影响本次运行）', String(e && e.message ? e.message : e));
  }

  const browser = await puppeteer.launch({
    executablePath: edge,
    headless: HEADFUL ? false : 'new',
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-features=Translate,BackForwardCache',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      // 浏览器 profile 必须放系统临时目录：放 OUT 里会残留 50MB+ 的 Cache 文件，
      // 污染截图目录（实测 _profile 占 52MB）。
      `--user-data-dir=${PROFILE}`,
    ],
    defaultViewport: { width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    protocolTimeout: 180000,
  });

  const page = await browser.newPage();
  if (!LIVE) await page.setRequestInterception(true);

  /* 收集 console / pageerror / requestfailed */
  const consoleErrors = [];
  const pageErrors = [];
  const failedReqs = [];
  const allConsole = [];

  if (!LIVE) {
    page.on('request', (request) => {
      handleBrowserRequest(request).catch((error) => {
        console.error('浏览器请求处理失败', error);
      });
    });
  }
  page.on('console', (m) => {
    const t = m.type();
    const txt = m.text();
    allConsole.push({ type: t, text: txt });
    if (t === 'error') consoleErrors.push(txt);
  });
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('requestfailed', (r) => {
    const u = r.url();
    failedReqs.push({ url: u, err: r.failure() ? r.failure().errorText : '' });
  });

  /* iPhone 14 Pro UA */
  await page.setUserAgent(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
  );

  section('加载首页');
  const t0 = Date.now();
  const resp = await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  ok('HTTP 200', resp && resp.status() === 200, `status=${resp && resp.status()}`);
  const loadMs = Date.now() - t0;
  info(`DOMContentLoaded 用时 ${loadMs}ms`);

  /* 等 boot 屏消失或主界面渲染 */
  // 注意：CSS 里隐藏启动屏用的类是 `.boot.hide`（不是 `.hidden`），
  // 且 display 始终保持 flex，只有 opacity 过渡到 0 / visibility 变 hidden。
  // 早期版本这里查 `classList.contains('hidden')` 与 `display === 'none'`，是写错的断言。
  let bootGone = false;
  let bootErr = '';
  try {
    await page.waitForFunction(
      () => {
        const b = document.getElementById('bootScreen');
        if (!b) return true;
        const cs = getComputedStyle(b);
        return (
          b.classList.contains('hide') ||
          cs.display === 'none' ||
          cs.visibility === 'hidden' ||
          cs.opacity === '0'
        );
      },
      { timeout: BOOT_WAIT_MS }
    );
    bootGone = true;
  } catch (e) {
    bootGone = false;
    bootErr = String((e && e.message) || e).slice(0, 120);
  }
  ok('启动屏已消失', bootGone, bootGone ? '' : `${BOOT_WAIT_MS}ms 内仍可见${bootErr ? ' · ' + bootErr : ''}`);
  await sleep(600);
  if (!LIVE) {
    ok('E2E 使用本地固定行情样本', mockedApiRequests > 0, `已模拟 ${mockedApiRequests} 次行情请求`);
  }

  /* ---------- 基本外壳断言 ---------- */
  section('外壳与 PWA 元信息');

  const shell = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    return {
      title: document.title,
      hasApp: !!q('#app'),
      hasTopbar: !!q('#topbar'),
      hasTabbar: !!q('#tabbar'),
      tabCount: document.querySelectorAll('.tab-btn').length,
      manifest: (q('link[rel="manifest"]') || {}).href || '',
      appleIcon: (q('link[rel="apple-touch-icon"]') || {}).href || '',
      appleCapable: (q('meta[name="apple-mobile-web-app-capable"]') || {}).content || '',
      themeColor: (q('meta[name="theme-color"]') || {}).content || '',
      viewport: (q('meta[name="viewport"]') || {}).content || '',
      bodyBg: getComputedStyle(document.body).backgroundColor,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      panelCount: document.querySelectorAll('.tab-panel').length,
    };
  });

  ok('document.title 非空', shell.title && shell.title.length > 0, shell.title);
  ok('#app 存在', shell.hasApp);
  ok('#topbar 存在', shell.hasTopbar);
  ok('#tabbar 存在', shell.hasTabbar);
  ok('底部 Tab 数量 = 5', shell.tabCount === 5, `实际 ${shell.tabCount}`);
  ok('Tab 面板数量 = 5', shell.panelCount === 5, `实际 ${shell.panelCount}`);
  ok('manifest 已声明', /manifest\.webmanifest/.test(shell.manifest), shell.manifest);
  ok('apple-touch-icon 已声明', /icon-180\.png/.test(shell.appleIcon), shell.appleIcon);
  ok('apple-mobile-web-app-capable=yes', shell.appleCapable === 'yes');
  ok('theme-color 已设置', /^#/.test(shell.themeColor), shell.themeColor);
  ok('viewport 含 viewport-fit=cover', /viewport-fit=cover/.test(shell.viewport), shell.viewport);
  ok('无横向溢出（scrollWidth <= clientWidth+1）',
    shell.scrollW <= shell.clientW + 1, `${shell.scrollW} vs ${shell.clientW}`);
  ok('深色主题生效（body 背景非白色）', !/rgb\(255,\s*255,\s*255\)/.test(shell.bodyBg), shell.bodyBg);

  /* ---------- 逐 Tab 截图 ---------- */
  section('五个 Tab 渲染与截图');

  const tabs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.tab-btn')).map((b) => ({
      tab: b.dataset.tab || b.getAttribute('data-tab') || '',
      label: (b.textContent || '').trim(),
    }))
  );
  info(`Tab: ${tabs.map((t) => `${t.tab}(${t.label})`).join(' / ')}`);
  ok('每个 Tab 都有 data-tab', tabs.every((t) => !!t.tab));

  const tabShots = [];
  for (const t of tabs) {
    if (!t.tab) continue;
    try {
      await page.evaluate((tab) => {
        const b = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
        if (b) b.click();
      }, t.tab);
      await sleep(1200);

      const st = await page.evaluate((tab) => {
        const panel = document.getElementById('tab-' + tab);
        const content = document.getElementById(tab + 'Content');
        const vis = panel ? getComputedStyle(panel).display !== 'none' : false;
        return {
          visible: vis,
          contentLen: content ? content.innerHTML.length : -1,
          textLen: content ? (content.innerText || '').trim().length : -1,
          hasEmpty: !!(content && content.querySelector('.empty')),
          hasErr: !!(content && content.querySelector('.err-box')),
          hasSkeleton: !!(content && content.querySelector('.skel')),
        };
      }, t.tab);

      ok(`Tab[${t.tab}] 面板可见`, st.visible);
      ok(`Tab[${t.tab}] 有内容（HTML>200 字符）`, st.contentLen > 200, `${st.contentLen} 字符`);
      ok(`Tab[${t.tab}] 无错误框`, !st.hasErr);

      const file = path.join(OUT, `tab-${t.tab}.png`);
      await page.screenshot({ path: file, fullPage: false });
      tabShots.push({ tab: t.tab, file, ...st });

      // 设置 Tab 专属校验：龙头战法策略选项 + 过滤明细分组 + 各策略初筛对比
      if (t.tab === 'settings') {
        const setCheck = await page.evaluate(() => {
          const sel = document.querySelector('select');
          const opts = sel ? [...sel.options].map((o) => ({ val: o.value, text: o.text })) : [];
          const hasDragon = opts.some((o) => o.val === 'dragon' && o.text.includes('龙头战法'));
          const hasEmotionRelay = opts.some((o) => o.val === 'emotionRelay' && o.text.includes('情绪接力交易模式'));
          const secRows = document.querySelectorAll('#tab-settings .tbl tr.row-sec');
          const titles = [...document.querySelectorAll('#tab-settings .card-title')].map((c) => (c.innerText || '').trim());
          const filterTitle = titles.find((t) => t.includes('股票池过滤明细'));
          return {
            optCount: opts.length,
            hasDragon,
            hasEmotionRelay,
            secRowCount: secRows.length,
            hasFilterTitle: !!filterTitle,
            filterTitleText: filterTitle || '',
          };
        });
        ok('设置页策略下拉包含「龙头战法」', setCheck.optCount >= 6 && setCheck.hasDragon, `选项数 ${setCheck.optCount}，含龙头=${setCheck.hasDragon}`);
        ok('设置页策略下拉包含「情绪接力交易模式」',
          setCheck.hasEmotionRelay, `含情绪接力=${setCheck.hasEmotionRelay}`);
        ok('过滤明细卡片标题包含当前策略名', setCheck.hasFilterTitle, setCheck.filterTitleText);
        ok('过滤明细表格包含阶段分组小标题', setCheck.secRowCount >= 2, `分组行数 ${setCheck.secRowCount}`);
        const relayGateCheck = await page.evaluate(() => {
          const sel = document.querySelector(
            '#tab-settings select[aria-label="要编辑哪个策略的过滤条件"]'
          );
          if (!sel) return { found: false, hasCompleteBarVolume: false };
          sel.value = 'emotionRelay';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const editor = document.querySelector('#settingsContent .settings-filter-editor');
          return {
            found: true,
            hasCompleteBarVolume: !!editor && editor.innerText.includes('最近完整日K量能确认'),
          };
        });
        ok('情绪接力因子门槛展示完整日K量能确认',
          relayGateCheck.found && relayGateCheck.hasCompleteBarVolume,
          JSON.stringify(relayGateCheck));

        section('桌面与移动端自适应');
        await page.evaluate(() => document.querySelector('.tab-btn[data-tab="today"]').click());
        await page.waitForFunction(() => {
          const content = document.querySelector('#todayContent');
          return content && content.querySelector('.today-market')
            && content.querySelector('.today-advice');
        }, { timeout: 5000 });
        for (const width of [1024, 1440, 1920]) {
          await page.setViewport({ width, height: 1000, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
          await page.waitForFunction(() => {
            const content = document.querySelector('#todayContent');
            return content && content.querySelector('.today-market')
              && content.querySelector('.today-advice');
          }, { timeout: 5000 });
          const desktopLayout = await page.evaluate(() => {
            const main = document.querySelector('#main');
            const content = document.querySelector('#todayContent');
            const settings = document.querySelector('#settingsContent');
            const tabbar = document.querySelector('#tabbar');
            const marketRect = content.querySelector('.today-market').getBoundingClientRect();
            const adviceRect = content.querySelector('.today-advice').getBoundingClientRect();
            const tabRect = tabbar.getBoundingClientRect();
            const mainRect = main.getBoundingClientRect();
            return {
              mainWidth: mainRect.width,
              mainCentered: Math.abs((mainRect.left + mainRect.right) / 2 - window.innerWidth / 2) < 2,
              contentColumns: getComputedStyle(content).gridTemplateColumns.split(' ').length,
              settingsColumns: getComputedStyle(settings).gridTemplateColumns,
              marketAndAdviceSideBySide: Math.abs(marketRect.top - adviceRect.top) < 2
                && marketRect.left < adviceRect.left,
              tabbarWidth: tabRect.width,
              tabbarMatchesContent: Math.abs(tabRect.width - mainRect.width) < 2,
              tabbarCentered: Math.abs((tabRect.left + tabRect.right) / 2 - window.innerWidth / 2) < 2,
              pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            };
          });
          ok(`桌面端 ${width}px 使用限宽双列且导航与内容对齐`,
            desktopLayout.mainWidth > 720 && desktopLayout.mainCentered
              && desktopLayout.contentColumns === 2
              && (desktopLayout.settingsColumns.includes('repeat(2') || desktopLayout.settingsColumns.split(' ').length === 2)
              && desktopLayout.marketAndAdviceSideBySide
              && desktopLayout.tabbarMatchesContent && desktopLayout.tabbarCentered
              && !desktopLayout.pageOverflow,
            JSON.stringify(desktopLayout));
        }
        await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await page.waitForFunction(() => document.querySelector('.today-market')
          && document.querySelector('.today-advice'), { timeout: 5000 });
        const mobileNavLayout = await page.evaluate(() => {
          const tabbar = document.querySelector('#tabbar').getBoundingClientRect();
          const market = document.querySelector('.today-market').getBoundingClientRect();
          const advice = document.querySelector('.today-advice').getBoundingClientRect();
          return {
            tabbarWidth: tabbar.width,
            viewportWidth: document.documentElement.clientWidth,
            contentStacked: advice.top > market.top,
            pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });
        ok('手机端底部导航保持满屏宽度',
          Math.abs(mobileNavLayout.tabbarWidth - mobileNavLayout.viewportWidth) < 2
            && !mobileNavLayout.pageOverflow,
          JSON.stringify(mobileNavLayout));
        ok('手机端内容恢复单列',
          mobileNavLayout.contentStacked && !mobileNavLayout.pageOverflow,
          JSON.stringify(mobileNavLayout));

        await page.evaluate(() => document.querySelector('.tab-btn[data-tab="settings"]').click());
        await page.waitForFunction(() => {
          const title = document.querySelector(
            '#settingsContent .settings-filter-editor .card-title'
          );
          return title && title.textContent.trim() === '过滤条件设置';
        }, { timeout: 10000 });

        /* ---- 过滤条件编辑器：可开关 / 可编辑 / 可自定义 ---- */
        const edCheck = await page.evaluate(() => {
          const titles = [...document.querySelectorAll('#tab-settings .card-title')]
            .map((c) => (c.innerText || '').trim());
          const title = titles.find((t) => t.includes('过滤条件设置'));
          const card = [...document.querySelectorAll('#tab-settings .card')]
            .find((c) => (c.querySelector('.card-title') || {}).innerText
              && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
          if (!card) return { hasTitle: false };
          const secTitles = [...card.querySelectorAll('.rule-sec-hd .t')].map((n) => (n.innerText || '').trim());
          const rows = [...card.querySelectorAll('.rule-row')];
          const switches = [...card.querySelectorAll('.rule-sw .switch')];
          const inputs = [...card.querySelectorAll('.rule-ctrl .input-xs')];
          const selects = [...card.querySelectorAll('.rule-ctrl select')];
          const addBtns = [...card.querySelectorAll('button')].filter((b) => /添加自定义条件/.test(b.innerText || ''));
          const sub = (card.querySelector('.card-sub') || {}).innerText || '';
          const numInputs = inputs.filter((i) => i.type === 'number').length;
          const textInputs = inputs.filter((i) => i.type === 'text').length;
          return {
            hasTitle: !!title,
            sub,
            secTitles,
            sectionCount: secTitles.length,
            rowCount: rows.length,
            switchCount: switches.length,
            selectCount: selects.length,
            numInputs,
            textInputs,
            addCount: addBtns.length,
            hasReset: [...card.querySelectorAll('button')].some((b) => /恢复默认/.test(b.innerText || '')),
            offRows: card.querySelectorAll('.rule-row.is-off').length,
            lockedSwitches: card.querySelectorAll('.rule-sw .switch.is-locked').length,
          };
        });
        ok('存在「过滤条件设置」卡片', edCheck.hasTitle, edCheck.hasTitle ? '已渲染' : '未找到');
        if (edCheck.hasTitle) {
          info(`过滤条件设置：${edCheck.sub}`);
          ok('编辑器包含 4 个条件分组（基础/主线/快照/因子）', edCheck.sectionCount >= 4,
            `分组 ${edCheck.sectionCount}：${edCheck.secTitles.join(' / ')}`);
          ok('编辑器渲染出 ≥ 10 行条件', edCheck.rowCount >= 10, `规则行 ${edCheck.rowCount}`);
          ok('每条条件都有独立开关', edCheck.switchCount >= 10, `开关 ${edCheck.switchCount}`);
          ok('条件阈值可编辑（数值输入框）', edCheck.numInputs >= 5, `数值输入 ${edCheck.numInputs}`);
          ok('提供运算符下拉（可改比较方式）', edCheck.selectCount >= 3, `下拉 ${edCheck.selectCount}`);
          ok('支持添加自定义条件', edCheck.addCount >= 2, `添加按钮 ${edCheck.addCount}`);
          ok('提供「恢复默认」按钮', edCheck.hasReset);
          ok('必需的停牌条件被锁定（不可关闭）', edCheck.lockedSwitches >= 1, `锁定开关 ${edCheck.lockedSwitches}`);

          for (const width of [393, 320]) {
            await page.setViewport({
              width, height: 852, deviceScaleFactor: width === 393 ? 2 : 1,
              isMobile: true, hasTouch: true,
            });
            const filterLayout = await page.evaluate(() => {
              const card = document.querySelector('#settingsContent .settings-filter-editor');
              const rows = [...card.querySelectorAll('.rule-row')];
              const marketCapRow = rows.find((row) => (row.querySelector('.rule-main .lbl')?.innerText || '').includes('总市值'));
              const rowOverflow = rows.some((row) => {
                const bounds = row.getBoundingClientRect();
                const ctrl = row.querySelector('.rule-ctrl');
                return ctrl && ctrl.getBoundingClientRect().right > bounds.right + 1;
              });
              const label = marketCapRow && marketCapRow.querySelector('.rule-main').getBoundingClientRect();
              const ctrl = marketCapRow && marketCapRow.querySelector('.rule-ctrl').getBoundingClientRect();
              return {
                gridRows: rows.every((row) => getComputedStyle(row).display === 'grid'),
                labelWidth: label ? label.width : 0,
                controlsBelowLabel: !!(label && ctrl && ctrl.top >= label.bottom - 1),
                rowOverflow,
                pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
              };
            });
            ok(`手机端 ${width}px 过滤行标签与控件分行且不溢出`,
              filterLayout.gridRows && filterLayout.labelWidth >= 200
                && filterLayout.controlsBelowLabel && !filterLayout.rowOverflow && !filterLayout.pageOverflow,
              JSON.stringify(filterLayout));
          }
          await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

          /* 交互：关掉第一条基础条件 → 已启用数量减少，且不崩溃 */
          const toggle = await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            if (!card) return null;
            const before = (card.querySelector('.card-sub') || {}).innerText || '';
            const sw = [...card.querySelectorAll('.rule-sec .rule-row .rule-sw .switch')]
              .find((s) => !s.classList.contains('is-locked'));
            if (!sw) return null;
            sw.click();
            return { before };
          });
          await sleep(2500);
          const afterToggle = await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            const errBox = !!document.querySelector('#tab-settings .err-box');
            return {
              sub: card ? ((card.querySelector('.card-sub') || {}).innerText || '') : '',
              offRows: card ? card.querySelectorAll('.rule-row.is-off').length : -1,
              errBox,
              bodyLen: document.body.innerHTML.length,
            };
          });
          ok('关闭一条过滤条件后计数下降',
            toggle && afterToggle.sub !== toggle.before,
            toggle ? `${toggle.before} → ${afterToggle.sub}` : '未找到可关闭的开关');
          ok('关闭后该行显示为已停用样式', afterToggle.offRows >= 1, `is-off 行 ${afterToggle.offRows}`);
          ok('切换过滤条件后页面未出错也未白屏',
            !afterToggle.errBox && afterToggle.bodyLen > 3000, `errBox=${afterToggle.errBox} body=${afterToggle.bodyLen}`);

          /* 复原：恢复默认，避免影响后续断言 */
          await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            if (!card) return;
            const b = [...card.querySelectorAll('button')].find((x) => /恢复默认/.test(x.innerText || ''));
            if (b) b.click();
          });
          await sleep(2500);
          const afterReset = await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            return card
              ? [...card.querySelectorAll('.rule-row.is-off')]
                .map((row) => (row.querySelector('.lbl') || {}).innerText || '')
              : null;
          });
          ok('「恢复默认」恢复条件并保留默认关闭的换手率门槛',
            !!afterReset && afterReset.length === 1 && afterReset[0].includes('换手率'),
            `is-off 条件 ${JSON.stringify(afterReset)}`);

          /* 添加自定义条件后保留当前位置 */
          const beforeAddScroll = await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            const button = card && [...card.querySelectorAll('button')]
              .find((b) => /添加自定义条件/.test(b.innerText || ''));
            if (!button) return null;
            button.scrollIntoView({ block: 'center' });
            return window.scrollY;
          });
          if (beforeAddScroll !== null) {
            await page.evaluate(() => {
              const card = [...document.querySelectorAll('#tab-settings .card')]
                .find((c) => (c.querySelector('.card-title') || {}).innerText
                  && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
              const button = card && [...card.querySelectorAll('button')]
                .find((b) => /添加自定义条件/.test(b.innerText || ''));
              if (button) button.click();
            });
            await sleep(2500);
          }
          const afterAddScroll = await page.evaluate(() => window.scrollY);
          ok('添加自定义条件后保持当前滚动位置',
            beforeAddScroll !== null && Math.abs(afterAddScroll - beforeAddScroll) <= 40,
            beforeAddScroll === null ? '未找到添加按钮'
              : `${beforeAddScroll} → ${afterAddScroll}`);

          const checkCustomRuleLayout = async (width) => {
            await page.setViewport({ width, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
            return page.evaluate(() => {
              const row = document.querySelector('#tab-settings .rule-row.is-custom');
              if (!row) return null;
              const ctrl = row.querySelector('.rule-ctrl');
              const rowRect = row.getBoundingClientRect();
              const ctrlRect = ctrl.getBoundingClientRect();
              const controls = [...ctrl.children]
                .filter((node) => getComputedStyle(node).display !== 'none')
                .map((node) => {
                const rect = node.getBoundingClientRect();
                return rect.left >= ctrlRect.left - 1
                  && rect.right <= ctrlRect.right + 1
                  && rect.right <= document.documentElement.clientWidth + 1;
                });
              return {
                hasField: !!ctrl.querySelector('[aria-label="条件字段"]'),
                hasOperator: !!ctrl.querySelector('[aria-label="运算符"]'),
                hasValue: !!ctrl.querySelector('[aria-label="阈值"]'),
                controlsVisible: controls.length > 0 && controls.every(Boolean),
                rowFits: rowRect.right <= document.documentElement.clientWidth + 1,
              };
            });
          };
          const layout393 = await checkCustomRuleLayout(393);
          ok('iPhone 宽度下自定义条件控件完整可见',
            !!layout393 && layout393.hasField && layout393.hasOperator && layout393.hasValue
              && layout393.controlsVisible && layout393.rowFits,
            JSON.stringify(layout393));
          const layout320 = await checkCustomRuleLayout(320);
          ok('窄屏下自定义条件控件完整可见',
            !!layout320 && layout320.hasField && layout320.hasOperator && layout320.hasValue
              && layout320.controlsVisible && layout320.rowFits,
            JSON.stringify(layout320));
          await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

          /* 清理新增条件，避免影响后续测试 */
          await page.evaluate(() => {
            const card = [...document.querySelectorAll('#tab-settings .card')]
              .find((c) => (c.querySelector('.card-title') || {}).innerText
                && c.querySelector('.card-title').innerText.includes('过滤条件设置'));
            const reset = card && [...card.querySelectorAll('button')]
              .find((b) => /恢复默认/.test(b.innerText || ''));
            if (reset) reset.click();
          });
          await sleep(2500);

          const staleDataNotice = await page.evaluate(async () => {
            const { renderToday } = await import('./js/views/today.js');
            const root = document.createElement('div');
            const level = {
              color: '#60a5fa', name: '中性', position: 0.6, picks: 3,
              badge: 'badge-neutral', advice: '测试',
            };
            const dims = Object.fromEntries(
              ['trend', 'breadth', 'sentiment', 'volume'].map((key) => [
                key, { name: key, score: 50, detail: {} },
              ])
            );
            renderToday(root, {
              error: '模拟刷新失败',
              indexes: [],
              result: {
                market: { score: 50, level, dims },
                level,
                plan: {
                  items: [{
                    name: '测试股', code: '600001', bid: 10, shares: 100,
                    stop: 9, tp1: 11, tp2: 12,
                  }],
                  totalAmount: 1000, cashLeft: 49000, perStockBudget: 10000,
                },
                poolStats: { output: 1 },
                capital: 50000,
                qualifiedCount: 1,
                strategyName: '测试策略',
                ml: { top: [] },
                loadedAt: Date.now(),
              },
            });
            return {
              warning: (root.querySelector('.err-box') || {}).textContent || '',
              hasResult: !!root.querySelector('.card'),
              copyDisabled: !!root.querySelector('.today-plan button[disabled]'),
            };
          });
          ok('刷新失败时保留旧结果并显示持续警告',
            staleDataNotice.warning.includes('仍显示上次数据') &&
              staleDataNotice.warning.includes('复制下单清单已停用') &&
              staleDataNotice.hasResult && staleDataNotice.copyDisabled,
            JSON.stringify(staleDataNotice));
        }
      }
    } catch (e) {
      ok(`Tab[${t.tab}] 渲染`, false, String(e.message || e));
    }
  }

  if (!LIVE) {
    section('主线成分股详情');
    await page.evaluate(() => {
      const todayTab = document.querySelector('.tab-btn[data-tab="today"]');
      if (todayTab) todayTab.click();
    });
    try {
      await page.waitForFunction(
        () => !!document.querySelector('#todayContent .today-mainline-stock'),
        { timeout: 5000 },
      );
      await page.evaluate(() => {
        const stock = document.querySelector('#todayContent .today-mainline-stock');
        if (stock) stock.click();
      });
      await page.waitForFunction(() => {
        const mask = document.getElementById('sheetMask');
        const title = document.querySelector('#sheetContent .sheet-title');
        return mask && !mask.classList.contains('hidden') && title;
      }, { timeout: 5000 });
      const detail = await page.evaluate(() => ({
        text: (document.querySelector('#sheetContent') || {}).innerText || '',
        toast: (document.querySelector('.toast') || {}).innerText || '',
      }));
      ok('点击 Top 6 主线成分股可打开对应详情',
        detail.text.includes('E2E样本股') && detail.text.includes('600000')
          && !detail.toast.includes('未找到该股票数据'),
        detail.text.slice(0, 100));
      await page.waitForFunction(() => {
        const status = document.querySelector('#sheetContent .chart-status');
        return status && status.textContent.startsWith('显示 ');
      }, { timeout: 15000 });
      const dailyStatus = await page.$eval(
        '#sheetContent .chart-status',
        (status) => status.textContent,
      );
      ok('push2his 不可用时详情图表回退到合格日 K',
        dailyStatus.includes('显示 60/80 根'),
        dailyStatus);
      await page.evaluate(() => {
        const back = document.querySelector('#sheetContent .sheet-back');
        if (back) back.click();
      });
      await page.waitForFunction(() => {
        const mask = document.getElementById('sheetMask');
        return !mask || mask.classList.contains('hidden');
      }, { timeout: 3000 });
    } catch (error) {
      ok('点击 Top 6 主线成分股可打开对应详情', false, String(error.message || error));
    }
  }

  /* ---------- 交互：刷新按钮 ---------- */
  section('交互：刷新 / 详情弹层 / 尾盘条');

  section('独立图表组件回归（不依赖推荐结果）');
  const chartComponent = await page.evaluate(async () => {
    const { createStockCharts } = await import('./js/stock-charts.js');
    const kl = {
      dates: ['2026-11-26 09:31', '2026-11-26 09:32'],
      open: Float64Array.from([10, 10.02]),
      close: Float64Array.from([10.02, 10.05]),
      high: Float64Array.from([10.03, 10.06]),
      low: Float64Array.from([9.99, 10.01]),
      vol: Float64Array.from([1000, 1300]),
      n: 2,
    };
    let allowed = false;
    let requests = 0;
    const charts = createStockCharts({
      dailyKline: kl,
      prevClose: 10,
      loadMinute: async () => { requests++; return kl; },
      canAutoRefresh: () => allowed,
      refreshIntervalMs: 30,
    });
    document.body.append(charts.element);
    await charts.refresh();
    const tabs = [...charts.element.querySelectorAll('.chart-tab')];
    tabs.find((b) => b.textContent.trim() === '分时').click();
    const switched = tabs[1].getAttribute('aria-selected') === 'true'
      && getComputedStyle(charts.element.querySelector('.minute-chart')
        .closest('.stock-chart-panel')).display !== 'none';
    const initialRequests = requests;
    await new Promise((resolve) => setTimeout(resolve, 85));
    const blockedWhenClosed = requests === initialRequests;
    allowed = true;
    await new Promise((resolve) => setTimeout(resolve, 85));
    const refreshedWhenAllowed = requests > initialRequests;
    charts.dispose();
    const disposedAt = requests;
    await new Promise((resolve) => setTimeout(resolve, 85));
    const stoppedAfterDispose = requests === disposedAt;
    charts.element.remove();
    return { switched, blockedWhenClosed, refreshedWhenAllowed, stoppedAfterDispose };
  });
  ok('独立图表组件可切换到分时', chartComponent.switched, JSON.stringify(chartComponent));
  ok('非交易时段不自动请求分钟数据', chartComponent.blockedWhenClosed);
  ok('允许刷新时定时请求分钟数据', chartComponent.refreshedWhenAllowed);
  ok('组件释放后停止分钟数据请求', chartComponent.stoppedAfterDispose);

  const btnState = await page.evaluate(() => {
    const b = document.getElementById('btnRefresh');
    if (!b) return null;
    return {
      text: (b.textContent || '').trim(),
      aria: (b.getAttribute('aria-label') || '').trim(),
      title: (b.getAttribute('title') || '').trim(),
      disabled: !!b.disabled,
    };
  });
  ok('刷新按钮存在', !!btnState, btnState ? (btnState.aria || btnState.text) : '');
  /* 图标按钮：无可见文字，靠 aria-label / title 提供可访问名称 */
  ok(
    '刷新按钮有可访问名称（aria-label 或 title）',
    !!btnState && (btnState.aria.length > 0 || btnState.title.length > 0),
    btnState ? `${btnState.aria} / ${btnState.title}` : ''
  );

  /* 点击一次刷新（离线环境下应给出可读错误或成功，不能白屏） */
  if (btnState && !LIVE) {
    info('点击刷新（离线预期：给出错误提示但不白屏）…');
    await page.evaluate(() => {
      const b = document.getElementById('btnRefresh');
      if (b) b.click();
    });
    await sleep(3500);
    const after = await page.evaluate(() => ({
      bodyLen: document.body.innerHTML.length,
      errBox: !!document.querySelector('.err-box'),
      toast: (document.querySelector('.toast') || {}).innerText || '',
      contentLen: (document.getElementById('todayContent') || {}).innerHTML
        ? document.getElementById('todayContent').innerHTML.length : 0,
    }));
    ok('刷新后页面未白屏（body>3000 字符）', after.bodyLen > 3000, `${after.bodyLen}`);
    info(`刷新后 todayContent ${after.contentLen} 字符，errBox=${after.errBox}`);
    await page.screenshot({ path: path.join(OUT, 'after-refresh.png') });
  }

  /* 详情弹层：点推荐卡片里的「K线详情」按钮（卡片本身不可点） */
  const hasPick = await page.evaluate(() => {
    const card = document.querySelector('.pick');
    if (!card) return null;
    const btns = [...card.querySelectorAll('button')];
    const detail = btns.find((b) => /K线|详情/.test((b.textContent || '').trim()));
    return {
      cardText: (card.innerText || '').slice(0, 40),
      btnText: detail ? (detail.textContent || '').trim() : '',
      found: !!detail,
    };
  });
  if (hasPick && hasPick.found) {
    info(`找到推荐卡片「${hasPick.cardText.split('\n')[0]}」，点击「${hasPick.btnText}」…`);
    try {
      await page.evaluate(() => {
        const card = document.querySelector('.pick');
        const btns = [...card.querySelectorAll('button')];
        const detail = btns.find((b) => /K线|详情/.test((b.textContent || '').trim()));
        if (detail) detail.click();
      });
      await sleep(1200);
      const sheet = await page.evaluate(() => {
        const m = document.getElementById('sheetMask');
        const s = document.getElementById('sheetContent');
        return {
          maskVisible: m ? !m.classList.contains('hidden') : false,
          contentLen: s ? s.innerHTML.length : 0,
          text: s ? (s.innerText || '').slice(0, 200) : '',
        };
      });
      ok('详情弹层可打开', sheet.maskVisible, `内容 ${sheet.contentLen} 字符`);
      if (sheet.maskVisible) {
        await page.screenshot({ path: path.join(OUT, 'sheet-detail.png') });

        const chartTabs = await page.evaluate(() => ({
          labels: [...document.querySelectorAll('#sheetContent .chart-tab')]
            .map((b) => (b.textContent || '').trim()),
          dailyVisible: !!document.querySelector('#sheetContent .daily-chart'),
          minutePanel: !!document.querySelector('#sheetContent .minute-chart'),
        }));
        ok('详情提供日K与分时切换', chartTabs.labels.includes('日K')
          && chartTabs.labels.includes('分时') && chartTabs.dailyVisible && chartTabs.minutePanel,
        JSON.stringify(chartTabs));
        const minuteSelected = await page.evaluate(() => {
          const button = [...document.querySelectorAll('#sheetContent .chart-tab')]
            .find((b) => (b.textContent || '').trim() === '分时');
          if (!button) return false;
          button.click();
          return button.getAttribute('aria-selected') === 'true'
            && getComputedStyle(document.querySelector('#sheetContent .minute-chart')
              .closest('.stock-chart-panel')).display !== 'none';
        });
        ok('分时切换后分钟图表面板可见', minuteSelected);

        // 弹层必须自带「返回」按钮：iPhone 主屏模式没有浏览器返回键，
        // 只能靠这个按钮退出弹层（见 ui.js openSheet 的说明）。
        const back = await page.evaluate(() => {
          const b = document.querySelector('#sheetContent .sheet-back');
          return { exists: !!b, text: b ? (b.textContent || '').trim() : '' };
        });
        ok('弹层有「返回」按钮', back.exists, back.exists ? back.text : '未找到 .sheet-back');

        // 点「返回」必须真的能关掉弹层
        const clicked = await page.evaluate(() => {
          const b = document.querySelector('#sheetContent .sheet-back');
          if (!b) return false;
          b.click();
          return true;
        });
        await sleep(600);
        const closed = await page.evaluate(() => {
          const m = document.getElementById('sheetMask');
          return m ? m.classList.contains('hidden') : true;
        });
        ok('点「返回」能关闭弹层', clicked && closed, closed ? '已关闭' : '仍然打开');
      }
    } catch (e) {
      ok('详情弹层可打开', false, String(e.message || e));
    }
  } else if (hasPick) {
    ok('详情弹层可打开', false, '推荐卡片内未找到「K线详情」按钮');
  } else {
    info('当前无推荐卡片（离线模式正常），跳过弹层测试');
  }

  /* ---------- Service Worker ---------- */
  section('Service Worker');
  const sw = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return { supported: false };
    // 注册是异步的：轮询最多 15s，避免「刚注册完就被判失败」的假阴性。
    let regs = await navigator.serviceWorker.getRegistrations();
    for (let i = 0; i < 30 && regs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 500));
      regs = await navigator.serviceWorker.getRegistrations();
    }
    return {
      supported: true,
      secure: window.isSecureContext,
      count: regs.length,
      scope: regs[0] ? regs[0].scope : '',
    };
  });
  ok('浏览器支持 Service Worker', sw.supported);
  if (sw.secure) {
    ok('SW 已注册（secure context）', sw.count > 0, `count=${sw.count} scope=${sw.scope}`);
  } else {
    info('非 secure context（局域网 http），SW 按设计不注册 —— 符合预期');
    ok('非 secure context 时不注册 SW（设计如此）', sw.count === 0);
  }

  /* ---------- 缓存 API ---------- */
  const cachesInfo = await page.evaluate(async () => {
    if (!('caches' in window)) return { supported: false };
    const keys = await caches.keys();
    return { supported: true, keys };
  });
  ok('CacheStorage 可用', cachesInfo.supported, cachesInfo.keys ? cachesInfo.keys.join(',') : '');

  /* ---------- IndexedDB ---------- */
  section('IndexedDB');
  const idb = await page.evaluate(async () => {
    const dbs = (indexedDB.databases ? await indexedDB.databases() : []).map((d) => d.name);
    return new Promise((resolve) => {
      const req = indexedDB.open('stock_advisor');
      req.onsuccess = () => {
        const db = req.result;
        const stores = Array.from(db.objectStoreNames);
        db.close();
        resolve({ ok: true, stores, dbs });
      };
      req.onerror = () => resolve({ ok: false, err: String(req.error), dbs });
      setTimeout(() => resolve({ ok: false, err: 'timeout', dbs }), 5000);
    });
  });
  ok('IndexedDB 数据库可打开', idb.ok, idb.err || '');
  ok('含 7 个对象仓库', idb.stores && idb.stores.length >= 7,
    idb.stores ? idb.stores.join(',') : '');

  /* ---------- 全页长截图 ---------- */
  section('整页截图');
  try {
    await page.evaluate(() => {
      const b = document.querySelector('.tab-btn[data-tab="today"]');
      if (b) b.click();
    });
    await sleep(800);
    await page.screenshot({ path: path.join(OUT, 'full-today.png'), fullPage: true });
    ok('整页截图成功', true, 'full-today.png');
  } catch (e) {
    ok('整页截图成功', false, String(e.message || e));
  }

  /* ---------- 错误汇总 ---------- */
  section('运行期错误汇总');
  const ignorePatterns = [
    /Failed to load resource/i,      // 离线时东财接口必然失败，属预期
    /net::ERR_/i,
    /NetworkError/i,
    /Load failed/i,
    /The Internet connection appears to be offline/i,
  ];
  const realConsoleErrors = consoleErrors.filter((t) => !ignorePatterns.some((re) => re.test(t)));
  const realPageErrors = pageErrors.filter((t) => !ignorePatterns.some((re) => re.test(t)));

  ok('无未捕获页面异常', realPageErrors.length === 0,
    realPageErrors.slice(0, 3).join(' | '));
  ok('无致命 console.error', realConsoleErrors.length === 0,
    realConsoleErrors.slice(0, 3).join(' | '));

  if (!LIVE) {
    info(`固定样本模式下浏览器请求失败 ${failedReqs.length} 次（行情响应由本地样本提供）`);
  } else {
    const emFails = failedReqs.filter((r) => /eastmoney\.com/.test(r.url));
    info(`东财接口失败 ${emFails.length} 次 / 总请求失败 ${failedReqs.length} 次`);
  }

  await browser.close();

  /* ---------- 汇总 ---------- */
  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  const report = {
    base: BASE,
    live: LIVE,
    mockedApiRequests,
    at: new Date().toISOString(),
    loadMs,
    passed,
    failed,
    results,
    consoleErrors,
    pageErrors,
    failedRequests: failedReqs.slice(0, 50),
    tabShots,
    shell,
    idb,
    sw,
  };
  await fsp.writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

  console.log('\n' + '='.repeat(70));
  if (failed === 0) {
    console.log(`\x1b[32m  浏览器 E2E 全部通过: ${passed} 项断言\x1b[0m`);
  } else {
    console.log(`\x1b[31m  通过 ${passed} 项，失败 ${failed} 项\x1b[0m`);
    results.filter((r) => !r.pass).forEach((r) => {
      console.log(`\x1b[31m    ✗ ${r.name}  ${r.extra}\x1b[0m`);
    });
  }
  console.log(`  截图目录: ${OUT}`);
  console.log(`  报告: ${path.join(OUT, 'report.json')}`);
  console.log('='.repeat(70));

  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n\x1b[31mE2E 崩溃：\x1b[0m', e);
  process.exit(2);
});
