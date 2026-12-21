/**
 * Cloudflare Worker：行情同源转发代理（GitHub Pages 等纯静态站点用）
 * ---------------------------------------------------------------------------
 * 作用：腾讯 proxy.finance.qq.com 不返回 CORS 头，浏览器直连会被拦。
 *       本 Worker 转发白名单内的行情 URL，并加上 CORS 头，浏览器即可读取。
 *       规则与本地 server.mjs 的 /__api/eastmoney 完全一致：
 *         GET <worker>/__api/eastmoney?url=<encodeURIComponent(上游URL)>
 *       另提供 GET <worker>/__ping → "ok"（健康检查）。
 *
 * 部署（需要 Cloudflare 账号）：
 *   cd cloudflare
 *   npx wrangler login        # 浏览器 OAuth 授权一次
 *   npx wrangler deploy       # 输出 https://stock-advisor-relay.<子域>.workers.dev
 * 然后把该地址填入 web/js/config.js 的 REMOTE_RELAY_BASE，再发布 GitHub Pages。
 *
 * 安全：只允许白名单主机 + 固定路径前缀；拒绝非 https / 带账号密码 / 非 443 端口。
 */

const EASTMONEY_HOSTS = new Set([
  'push2test.eastmoney.com',
  'push2.eastmoney.com',
  '8.push2.eastmoney.com',
  '1.push2.eastmoney.com',
  '2.push2.eastmoney.com',
  '4.push2.eastmoney.com',
  '5.push2.eastmoney.com',
  'push2his.eastmoney.com',
  '3.push2his.eastmoney.com',
  '6.push2his.eastmoney.com',
  '1.push2his.eastmoney.com',
  'push2ex.eastmoney.com',
]);

const MAX_BODY = 8 * 1024 * 1024;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

function isAllowedUpstream(target) {
  if (target.protocol !== 'https:') return false;
  if (target.port && target.port !== '443') return false;
  if (target.username || target.password) return false;
  if (EASTMONEY_HOSTS.has(target.hostname)) {
    return target.pathname.startsWith('/api/qt/');
  }
  if (target.hostname === 'proxy.finance.qq.com') {
    return target.pathname.startsWith('/cgi/cgi-bin/rank/') ||
      target.pathname.startsWith('/ifzqgtimg/appstock/app/');
  }
  if (target.hostname === 'qt.gtimg.cn') {
    return target.pathname.startsWith('/q=');
  }
  return false;
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request) {
    const requestUrl = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (requestUrl.pathname === '/__ping') {
      return new Response('ok', {
        headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (requestUrl.pathname !== '/__api/eastmoney') {
      return new Response('Not Found', { status: 404, headers: CORS });
    }

    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { ...CORS, Allow: 'GET' },
      });
    }

    let target;
    try {
      target = new URL(requestUrl.searchParams.get('url') || '');
    } catch (e) {
      return jsonError(400, 'Invalid upstream URL');
    }
    if (!isAllowedUpstream(target)) {
      return jsonError(403, 'Upstream endpoint is not allowed');
    }

    const headers = { Accept: 'application/json, text/plain, */*' };
    // 腾讯行情要求带 Referer / UA，转发时补上（不转发客户端 Cookie）
    if (target.hostname === 'proxy.finance.qq.com' || target.hostname === 'qt.gtimg.cn') {
      headers.Referer = 'https://gu.qq.com/';
      headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
    }

    try {
      const upstream = await fetch(target.href, { headers, redirect: 'error' });
      const body = await upstream.arrayBuffer();
      if (body.byteLength > MAX_BODY) {
        return jsonError(502, 'Upstream response is too large');
      }
      return new Response(body, {
        status: upstream.status,
        headers: {
          ...CORS,
          'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (e) {
      return jsonError(502, 'Upstream request failed');
    }
  },
};