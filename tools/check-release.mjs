import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const errors = [];

function requireFile(file, label) {
  if (!fs.existsSync(file)) errors.push(`${label} 缺失：${path.relative(ROOT, file)}`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const swPath = path.join(WEB, 'sw.js');
const sw = fs.readFileSync(swPath, 'utf8');
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const swVersion = sw.match(/^\s*const VERSION = ['"]v([^'"]+)['"];/m);

if (!swVersion || swVersion[1] !== pkg.version) {
  errors.push(`版本不一致：package.json=${pkg.version}，web/sw.js=${swVersion ? swVersion[1] : '未找到'}`);
}
if (!changelog.includes(`## v${pkg.version} ·`)) {
  errors.push(`CHANGELOG.md 缺少 v${pkg.version} 记录`);
}

requireFile(path.join(WEB, 'index.html'), '入口页面');
requireFile(path.join(WEB, '.nojekyll'), 'Pages 配置');

const indexHtml = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
for (const match of indexHtml.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
  const ref = match[1];
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(ref)) continue;
  const relative = decodeURIComponent(ref.split(/[?#]/, 1)[0]);
  const target = path.resolve(WEB, relative);
  if (!target.startsWith(WEB + path.sep) || !fs.existsSync(target)) {
    errors.push(`index.html 引用的本地资源缺失：${ref}`);
  }
}

const manifestPath = path.join(WEB, 'manifest.webmanifest');
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const icon of manifest.icons || []) {
    const target = path.resolve(WEB, icon.src);
    if (!target.startsWith(WEB + path.sep) || !fs.existsSync(target)) {
      errors.push(`manifest 图标资源缺失：${icon.src}`);
    }
  }
}

const precache = sw.match(/const PRECACHE = \[([\s\S]*?)\];/);
if (!precache) {
  errors.push('web/sw.js 缺少 PRECACHE 清单');
} else {
  for (const match of precache[1].matchAll(/['"]\.\/([^'"]+)['"]/g)) {
    const target = path.resolve(WEB, match[1]);
    if (!target.startsWith(WEB + path.sep) && target !== WEB) {
      errors.push(`Service Worker 预缓存路径越界：${match[0]}`);
    } else if (!fs.existsSync(target)) {
      errors.push(`Service Worker 预缓存资源缺失：${match[1]}`);
    }
  }
}

let checkedLinks = 0;
const markdownFiles = [
  'README.md',
  'CHANGELOG.md',
  ...fs.readdirSync(path.join(ROOT, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.join('docs', name)),
];
for (const relativeFile of markdownFiles) {
  const file = path.join(ROOT, relativeFile);
  const content = fs.readFileSync(file, 'utf8');
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    let ref = match[1].trim().split(/\s+/, 1)[0];
    if (ref.startsWith('<') && ref.endsWith('>')) ref = ref.slice(1, -1);
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(ref)) continue;
    const localPath = decodeURIComponent(ref.split(/[?#]/, 1)[0]);
    if (!localPath) continue;
    checkedLinks += 1;
    if (!fs.existsSync(path.resolve(path.dirname(file), localPath))) {
      errors.push(`${relativeFile} 中的本地链接目标缺失：${ref}`);
    }
  }
}

if (errors.length) {
  console.error('发布文件检查失败：');
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log(
    `发布文件检查通过：v${pkg.version}，入口、manifest、Service Worker 预缓存资源完整；` +
    `${checkedLinks} 个文档链接均有效。`
  );
}
