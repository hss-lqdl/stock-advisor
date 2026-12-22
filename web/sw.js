/* ============================================================
   sw.js — Service Worker
   作用：把 App 外壳（HTML/CSS/JS/图标）缓存到本地，
        断网或弱网时仍能打开界面。
   注意：行情数据来自东方财富接口，不走本 SW，永远实时。

   【缓存策略：缓存优先 + 版本号更新（v1.5.52 起）】
   同源静态资源优先读本地缓存，打开页面不再等网络，提速明显。
   旧版本代码被缓存钉死的问题由 VERSION 版本化缓存解决：
   - 每次改动 web/ 下的文件都必须 bump VERSION（见 CHANGELOG 开头规则）；
   - 新 SW install 时 cache:'reload' 拉一份全新文件写入新缓存，activate 删除旧缓存；
   - main.js registerSW 检测到新 SW 会 SKIP_WAITING 并在 controllerchange 时自动刷新一次。

   生效条件：仅在 https 或 localhost/127.0.0.1 下注册成功
            （局域网 http://192.168.x.x 不是 secure context，无法注册）
   ============================================================ */

const VERSION = 'v1.5.52';
const CACHE = 'stock-advisor-' + VERSION;

/* 预缓存清单：App 外壳全部静态资源 */
const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './style.css',

  './js/main.js',
  './js/constants.js',
  './js/config.js',
  './js/relay.js',
  './js/api.js',
  './js/tencent-source.js',
  './js/store.js',
  './js/filters.js',
  './js/universe.js',
  './js/mainline.js',
  './js/market.js',
  './js/indicators.js',
  './js/strategy.js',
  './js/plan.js',
  './js/backtest.js',
  './js/charts.js',
  './js/stock-charts.js',
  './js/ui.js',
  './js/engine.js',

  './js/views/today.js',
  './js/views/mainline.js',
  './js/views/picks.js',
  './js/views/positions.js',
  './js/views/settings.js',
'./js/views/settings-filter.js',

  './icons/icon.svg',
  './icons/favicon-64.png',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/icon-1024.png',
];

/* ---------------- 安装：预缓存 ---------------- */

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 逐个添加，单个失败不影响整体（避免 addAll 全失败）
    await Promise.all(PRECACHE.map(async (url) => {
      try {
        await cache.add(new Request(url, { cache: 'reload' }));
      } catch (e) {
        // 忽略单个资源失败（例如某些浏览器不支持 cache: 'reload'）
      }
    }));
    await self.skipWaiting();
  })());
});

/* ---------------- 激活：清理旧版本 ---------------- */

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('stock-advisor-') && k !== CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

/* ---------------- 请求拦截 ---------------- */

/* 【缓存策略：缓存优先（stale-while-revalidate 思路，配合版本号更新）】
   v1.5.52 起改回缓存优先：
   - 打开页面时同源静态资源（HTML/JS/CSS/图标）全部直接从本地 Cache Storage 读取，
     不再每次打开都先等一轮网络（GitHub Pages 在国内时快时慢，一次打开要等十几到几十个请求）。
   - 新版本靠 VERSION 变更触发 SW 更新：新 SW install 时用 cache:'reload' 拉一份全新文件进新缓存，
     activate 清掉旧版本缓存，再 SKIP_WAITING → clients.claim() → 页面 controllerchange 自动 reload
     一次拿到新版（见 main.js registerSW）。
   - 缓存里没有的请求才走网络；离线且无缓存才返回 503。 */
self.addEventListener('fetch', (event) => {
  const req = event.request;

  // 只处理 GET
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 只处理同源请求（行情接口是跨域的，直接放行给网络）
  if (url.origin !== self.location.origin) return;

  // 导航请求：优先返回缓存的 index.html（秒开），没有缓存再走网络
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = (await cache.match('./index.html')) || (await cache.match('./'));
      if (hit) return hit;
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.status === 200) cache.put('./index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch (e) {
        return new Response('离线且无缓存', {
          status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }

  // 同源静态资源：缓存优先，未命中再走网络并回写缓存
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.status === 200 && fresh.type === 'basic') {
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch (e) {
      return new Response('离线', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  })());
});

/* ---------------- 消息：手动清缓存 / 查询版本 ---------------- */

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'GET_VERSION') {
    event.source && event.source.postMessage({ type: 'VERSION', version: VERSION });
  } else if (data.type === 'CLEAR_CACHE') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      event.source && event.source.postMessage({ type: 'CLEARED' });
    })());
  }
});
