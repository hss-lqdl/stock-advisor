# 项目文件清单

本文件记录仓库内的主要文件职责；新增、删除或重命名项目文件时同步更新。

## 目录结构

```text
stock_advisor/
├── .editorconfig
├── .gitattributes
├── .gitignore
├── CHANGELOG.md
├── README.md
├── package.json
├── server.mjs
├── server.py
├── 启动.bat
├── docs/
│   ├── ARCHITECTURE.md
│   ├── BACKLOG.md
│   ├── DEPLOY.md
│   └── FILES.md
├── tools/
│   ├── check-release.mjs
│   ├── e2e-browser.mjs
│   ├── make_icons.py
│   ├── publish-pages.mjs
│   ├── selftest.mjs
│   ├── verify-live.mjs
│   └── _e2e/
│       └── package.json
└── web/
    ├── .nojekyll
    ├── index.html
    ├── manifest.webmanifest
    ├── style.css
    ├── sw.js
    ├── icons/
    │   ├── favicon-64.png
    │   ├── icon-1024.png
    │   ├── icon-180.png
    │   ├── icon-192.png
    │   ├── icon-512.png
    │   ├── icon.svg
    │   └── maskable-512.png
    └── js/
        ├── api.js
        ├── backtest.js
        ├── charts.js
        ├── config.js
        ├── constants.js
        ├── engine.js
        ├── filters.js
        ├── indicators.js
        ├── main.js
        ├── mainline.js
        ├── market.js
        ├── plan.js
        ├── stock-charts.js
        ├── store.js
        ├── strategy.js
        ├── ui.js
        ├── universe.js
        └── views/
            ├── mainline.js
            ├── picks.js
            ├── positions.js
            ├── settings-filter.js
            ├── settings.js
            └── today.js
```

`tools/_e2e/node_modules/`, `tools/_e2e/package-lock.json`, browser profiles, screenshots,
and `.server_url` are local/ignored artifacts; they are not release files.

## 文件职责

| 路径 | 职责 |
|---|---|
| `README.md` | 用户指南、运行方式、策略说明与风险提示 |
| `CHANGELOG.md` | 版本记录；应用版本需与 `package.json` 和 `web/sw.js` 一致 |
| `package.json` | Node 版本要求及开发、测试、发布命令 |
| `server.mjs` / `server.py` | 本地静态服务器；Node 主用，Python 作为备用 |
| `启动.bat` | Windows 一键启动器 |
| `docs/ARCHITECTURE.md` | 模块边界、数据流与关键约定 |
| `docs/BACKLOG.md` | 已知限制、后续改进与技术债 |
| `docs/DEPLOY.md` | GitHub Pages 部署、日常更新与排错 |
| `docs/FILES.md` | 本文件：仓库文件地图 |
| `web/` | 可独立托管的静态 PWA；不需要构建步骤 |
| `web/js/api.js` | 行情请求、重试、分页与数据解析；东财不可达时自动降级备用源 |
| `web/js/tencent-source.js` | 腾讯行情备用源（快照 / 板块 / 日 K / 分时）与板块归属回填 |
| `web/js/relay.js` | 同源 / 远程转发（Worker、Netlify Function）候选地址解析 |
| `cloudflare/` | 远程行情转发：Cloudflare Worker（`relay-worker.js` + `wrangler.toml`） |
| `netlify/functions/relay.mjs` | 远程行情转发：Netlify Function（v2）版本 |
| `vps/relay-server.mjs` | 远程行情转发：自建 VPS 独立 Node 转发服务（白名单 + CORS，默认 `127.0.0.1:8790`） |
| `vps/stock-advisor-relay.service` | 自建 VPS 转发服务的 systemd 单元 |
| `web/js/store.js` | IndexedDB 持久化 |
| `web/js/engine.js` | 行情加载、股票池与分析流程 |
| `web/js/main.js` | 应用状态、启动、刷新、页面编排 |
| `web/js/views/` | 今日、主线、推荐、持仓、设置等视图 |
| `web/sw.js` | PWA 缓存清单与 Service Worker 版本 |
| `tools/selftest.mjs` | 离线自测；可选 `--live` 运行联网断言 |
| `tools/e2e-browser.mjs` | 基于 Edge/Puppeteer 的浏览器端到端测试 |
| `tools/verify-live.mjs` | 线上数据与部署状态检查 |
| `tools/check-release.mjs` | 检查版本同步、入口资源和 SW 预缓存文件 |
| `tools/publish-pages.mjs` | 检查发布条件并将 `web/` 发布到 GitHub Pages |
| `tools/make_icons.py` | 重新生成 PWA 图标 |

## 常用命令

```bash
npm start                 # 启动本地服务器
npm test                  # 离线自测
npm run test:live         # 联网自测
npm run test:e2e          # 固定行情样本的浏览器 E2E（不依赖外网）
npm run test:e2e:live     # 真实行情联网浏览器 E2E
npm run release:check     # 离线自测 + 发布文件检查
npm run publish           # 执行 GitHub Pages 发布流程
```

发布脚本要求在 `main` 分支、工作区干净，并重新运行发布文件检查与离线自测。
它不会提交本地改动；未提交文件不会进入源码提交。

## 授权状态

当前 `package.json` 标记为 `UNLICENSED` 且 `private: true`，仓库没有 `LICENSE` 文件。
这是有意保留的未授权状态；公开托管网页不代表授予代码再分发或修改许可。
如需开源授权，应由项目所有者先确定许可证。
