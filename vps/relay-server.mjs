#!/usr/bin/env node
/* ============================================================
   vps/relay-server.mjs — 行情转发服务（自建 VPS 版）
   ------------------------------------------------------------
   纯静态站点（GitHub Pages）部署时，浏览器通过 HTTPS 远程转发访问
   无 CORS 头的行情上游；本服务只做白名单内的转发，不托管静态文件。

   接口（与 server.mjs 完全一致）：
     GET /__ping                                  → 200 "ok"
     GET /__api/eastmoney?url=<encodeURIComponent(上游URL)>  → 转发上游
   白名单：东财行情 hosts 仅 /api/qt/；腾讯 proxy.finance.qq.com 仅
   /cgi/cgi-bin/rank/ 与 /ifzqgtimg/appstock/app/；qt.gtimg.cn 仅 /q=
   所有响应带 Access-Control-Allow-Origin: *，并支持 OPTIONS 预检。

   运行（建议只监听回环地址，由 nginx / Caddy 提供 HTTPS）：
     RELAY_HOST=127.0.0.1 RELAY_PORT=8790 node vps/relay-server.mjs
   部署说明见 docs/DEPLOY.md 第八节。
   ============================================================ */

import http from 'node:http';
import { pathToFileURL } from 'node:url';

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
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** 白名单：与 server.mjs 的 isAllowedUpstream 一致 */
export function isAllowedUpstream(target) {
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

function corsHeaders(allowOrigin) {
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}

function sendJSON(res, status, obj, extra = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

export async function proxyEastmoney(reqUrl, res, allowOrigin = '*') {
  let target;
  try {
    const requestUrl = new URL(reqUrl, 'http://localhost');
    target = new URL(requestUrl.searchParams.get('url') || '');
  } catch (error) {
    sendJSON(res, 400, { error: 'Invalid upstream URL' }, corsHeaders(allowOrigin));
    return;
  }

  if (!isAllowedUpstream(target)) {
    sendJSON(res, 403, { error: 'Upstream endpoint is not allowed' }, corsHeaders(allowOrigin));
    return;
  }

  try {
    const headers = { Accept: 'application/json, text/plain, */*' };
    // 腾讯行情只接受带 Referer/UA 的来源（不转发客户端 Cookie）
    if (target.hostname === 'proxy.finance.qq.com' || target.hostname === 'qt.gtimg.cn') {
      headers.Referer = 'https://gu.qq.com/';
      headers['User-Agent'] = UA;
    }
    const upstream = await fetch(target.href, {
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
      headers,
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    if (body.length > MAX_BODY) {
      sendJSON(res, 502, { error: 'Upstream response is too large' }, corsHeaders(allowOrigin));
      return;
    }
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(allowOrigin),
    });
    res.end(body);
  } catch (error) {
    console.error('[行情转发失败]', target.hostname, error.message);
    sendJSON(res, 502, { error: 'Upstream request failed' }, corsHeaders(allowOrigin));
  }
}

export function createRelayServer(opt = {}) {
  const allowOrigin = opt.allowOrigin || '*';
  return http.createServer(async (req, res) => {
    const url = req.url || '/';
    const pathname = url.split('?')[0];

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Content-Length': '0', ...corsHeaders(allowOrigin) });
      res.end();
      return;
    }

    if (pathname === '/__ping') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...corsHeaders(allowOrigin),
      });
      res.end('ok');
      return;
    }

    if (pathname === '/__api/eastmoney') {
      if (req.method !== 'GET') {
        res.writeHead(405, {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, OPTIONS',
          ...corsHeaders(allowOrigin),
        });
        res.end('Method Not Allowed');
        return;
      }
      await proxyEastmoney(url, res, allowOrigin);
      return;
    }

    sendJSON(res, 404, { error: 'Not found' }, corsHeaders(allowOrigin));
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = process.env.RELAY_HOST || '127.0.0.1';
  const port = Number(process.env.RELAY_PORT || 8790);
  const allowOrigin = process.env.ALLOW_ORIGIN || '*';
  const server = createRelayServer({ allowOrigin });
  server.listen(port, host, () => {
    console.log(`[relay] listening on http://${host}:${port} (allow-origin: ${allowOrigin})`);
  });
  const stop = (sig) => {
    console.log(`[relay] ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}