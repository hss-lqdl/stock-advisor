/**
 * Netlify Function（v2）· 行情同源转发代理
 * ---------------------------------------------------------------------------
 * 与 cloudflare/relay-worker.js、server.mjs 的 /__api/eastmoney 规则一致：
 *   GET <站点>/__api/eastmoney?url=<encodeURIComponent(上游URL)>
 * 部署（需要 Netlify 账号，免费额度即可）：
 *   npx netlify-cli login          # 浏览器授权
 *   npx netlify-cli deploy --prod --dir=netlify/public
 * 成功后把 https://<你的站点>.netlify.app 填入 web/js/config.js 的 REMOTE_RELAY_BASE。
 * 说明：netlify.app / app.netlify.com 在国内网络实测可访问（Cloudflare workers.dev 不可达）。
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

export default async function relay(request) {
  const requestUrl = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: { ...CORS, Allow: 'GET' } });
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
}

/** Netlify Functions v2 的路由配置：在站点根路径 /__api/eastmoney 上提供 */
export const config = { path: '/__api/eastmoney' };