import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const BASE = new URL(process.argv[2] || 'https://hss-lqdl.github.io/stock-advisor/');
if (!BASE.pathname.endsWith('/')) BASE.pathname += '/';

const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const localSw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8');
const localVersion = (localSw.match(/^\s*const VERSION = ['"]v([^'"]+)['"];/m) || [])[1];
const precache = localSw.match(/const PRECACHE = \[([\s\S]*?)\];/);

if (!localVersion || localVersion !== packageJson.version) {
  console.error(`本地版本不一致：package.json=${packageJson.version}，sw.js=${localVersion || '未找到'}`);
  process.exit(1);
}
if (!precache) {
  console.error('本地 web/sw.js 没有 PRECACHE 清单');
  process.exit(1);
}

const resources = [];
for (const match of precache[1].matchAll(/['"]\.\/([^'"]*)['"]/g)) {
  const file = match[1] || '.';
  if (!resources.some((item) => item.file === file)) resources.push({ file, url: new URL(file, BASE) });
}

let failures = 0;
const bust = (url) => {
  const request = new URL(url);
  request.searchParams.set('t', String(Date.now()));
  return request;
};

console.log(`线上静态验收：${BASE.href}`);
console.log(`本地目标版本：v${packageJson.version}，检查 ${resources.length} 个预缓存资源`);

for (const resource of resources) {
  try {
    const response = await fetch(bust(resource.url));
    const bytes = new Uint8Array(await response.arrayBuffer());
    const okHttp = response.status === 200;
    const okSize = resource.file === '.nojekyll' ? bytes.length === 0 : bytes.length > 0;
    if (!okHttp || !okSize) failures += 1;
    console.log(
      `${okHttp && okSize ? 'OK  ' : 'FAIL'} ${resource.file.padEnd(30)} ` +
      `HTTP ${response.status}  ${bytes.length} B`
    );
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${resource.file.padEnd(30)} ${error.message}`);
  }
}

const swResponse = await fetch(bust(new URL('sw.js', BASE)));
const remoteSw = await swResponse.text();
const remoteVersion = (remoteSw.match(/^\s*const VERSION = ['"]v([^'"]+)['"];/m) || [])[1] || '';
if (!swResponse.ok || remoteVersion !== packageJson.version) failures += 1;
console.log(`远端 sw.js VERSION = ${remoteVersion || '(未找到)'}`);
console.log(`版本与本地一致: ${swResponse.ok && remoteVersion === packageJson.version ? 'yes' : 'no'}`);

const indexResponse = await fetch(bust(new URL('index.html', BASE)));
const indexHtml = await indexResponse.text();
const absoluteRefs = (indexHtml.match(/(?:src|href)="\//g) || []).length;
if (!indexResponse.ok || absoluteRefs !== 0) failures += 1;
console.log(`index.html 绝对路径引用数（应为 0）: ${absoluteRefs}`);

try {
  const manifestResponse = await fetch(bust(new URL('manifest.webmanifest', BASE)));
  const manifest = JSON.parse(await manifestResponse.text());
  if (!manifestResponse.ok || !manifest.start_url || !manifest.scope || !manifest.icons?.length) {
    failures += 1;
  }
  console.log(
    `manifest start_url=${manifest.start_url} scope=${manifest.scope} ` +
    `display=${manifest.display} icons=${(manifest.icons || []).length}`
  );
} catch (error) {
  failures += 1;
  console.log(`manifest 校验失败：${error.message}`);
}

console.log(`\n结论: ${failures === 0 ? '静态验收通过' : `有 ${failures} 项异常`}`);
process.exit(failures === 0 ? 0 : 1);
