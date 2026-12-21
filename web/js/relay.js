/* ============================================================
   relay.js — 行情同源 / 远程转发地址解析
   ------------------------------------------------------------
   浏览器直连行情上游有时会失败：
     · 腾讯 proxy.finance.qq.com 不返回 CORS 头，纯静态站点（GitHub Pages）
       必须经远程转发（Cloudflare Worker / Netlify Function，见 config.js
       的 REMOTE_RELAY_BASE）；
     · 东财生产镜像被本机网络重置 / 5xx 时，本地 server.mjs 的同源转发可绕过。
   候选转发地址（按优先级）：
     1) 私有/回环地址访问时：同源 /__api/eastmoney（本地 server.mjs）
     2) 配置了 REMOTE_RELAY_BASE 时：远程转发
     3) 公网部署且同源 /__ping 探测成功（server.mjs 自带转发）时：同源
   转发接口约定：GET <base>/__api/eastmoney?url=<encodeURIComponent(上游URL)>
   ============================================================ */

import { REMOTE_RELAY_BASE } from './config.js';

const RELAY_PATH = '/__api/eastmoney';

/** 私有 / 回环主机（本地服务只在这些地址下启用同源转发） */
export function isPrivateHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\./.test(h) ||
    /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

/** 拼接转发地址：<base>/__api/eastmoney?url=<target.href>；非法返回 '' */
export function buildRelayURL(base, target) {
  try {
    const baseUrl = new URL(String(base || ''));
    const proxy = new URL(RELAY_PATH, baseUrl.origin);
    proxy.searchParams.set('url', target.href);
    return proxy.href;
  } catch (e) {
    return '';
  }
}

let sameOriginRelayProbe = null;

/** 测试用：重置同源转发探测缓存 */
export function resetRelayState() {
  sameOriginRelayProbe = null;
}

async function probeSameOriginRelay(origin) {
  if (!sameOriginRelayProbe) {
    sameOriginRelayProbe = (async () => {
      try {
        const res = await fetch(new URL('/__ping', origin), { credentials: 'omit', cache: 'no-store' });
        if (!res.ok) return false;
        return String(await res.text()).trim() === 'ok';
      } catch (e) {
        return false;
      }
    })();
  }
  return sameOriginRelayProbe;
}

/**
 * 某个上游 URL 可用的转发地址（按优先级）。
 * @param {URL} target 上游地址（须 https）
 * @param {(u: URL) => boolean} allow 上游 host/path 白名单
 * @param {{ remoteBase?: string }} [opt] 测试可覆盖远程转发基地址
 * @returns {Promise<string[]>}
 */
export async function relayCandidates(target, allow, opt = {}) {
  if (typeof window === 'undefined' || !window.location) return [];
  const { hostname, origin } = window.location;
  if (!origin || !/^https?:\/\//.test(origin)) return [];
  if (!target || target.protocol !== 'https:') return [];
  if (typeof allow === 'function' && !allow(target)) return [];

  const out = [];
  const sameOrigin = buildRelayURL(origin, target);
  const privateHost = isPrivateHost(hostname);
  if (privateHost && sameOrigin) out.push(sameOrigin);

  const remoteBase = opt && opt.remoteBase !== undefined ? opt.remoteBase : REMOTE_RELAY_BASE;
  const remote = remoteBase ? buildRelayURL(remoteBase, target) : '';
  if (remote && !out.includes(remote)) out.push(remote);

  if (!privateHost && !remote && sameOrigin) {
    if (await probeSameOriginRelay(origin)) out.push(sameOrigin);
  }
  return out;
}