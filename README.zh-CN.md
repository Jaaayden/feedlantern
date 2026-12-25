<div align="center">

<img src="public/favicon.svg" width="96" height="96" alt="FeedLantern 订阅灯图标">

# FeedLantern · 订阅灯

**把任意网页变成你的 RSS 订阅 — 自托管、可视化，数据留在自己的服务器上。**

[![最新版本][badge-release]][url-releases]
[![CI][badge-ci]][url-ci]
[![许可证: MITNC-1.1][badge-license]](LICENSE)
[![Docker GHCR][badge-docker]][url-packages]
[![Node.js 24 LTS][badge-node]][url-node]

[English](README.md) | **简体中文**

[核心亮点](#核心亮点) · [界面预览](#界面预览) · [实测数据](#实测数据) · [AI Agent 安装](#通过-ai-agent-安装推荐) · [快速开始](#快速开始) · [隐私与安全](#隐私与安全) · [文档](#文档) · [许可证](#许可证)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/hero-dark.png">
  <img src="docs/screenshots/zh/hero-light.png" alt="FeedLantern 全部订阅界面，展示网页转 RSS、双语翻译订阅、暂停状态、筛选栏与 OPML 导出" width="960">
</picture>

<br>
<em>全部订阅界面：统一管理网页抓取与双语 RSS 翻译订阅，支持筛选、视图切换与深浅色主题（纯合成演示数据）。</em>

</div>

---

输入网址，自动识别文章列表；识别不准就在页面上点选调整。预览、批量识别与后台定时刷新共用同一套提取逻辑，输出规范的 RSS 2.0、Atom 1.0 与 JSON Feed 1.1 地址，交给任意阅读器订阅。

## 核心亮点

- **网页转 RSS + 静态直连快速路径** — 真实 Chromium 渲染动态页面、懒加载与 Cookie 登录态；当轻量静态 HTML 提取与 Chromium 结果严格一致时，后续刷新自动跳过启动浏览器，页面改版时无缝回退。
- **可视化点选与多页采集** — 在真实渲染的页面上点选元素或编辑 CSS 选择器，方向键一键扩大/缩小选区。支持“下一页”链接或按钮、URL 页码模板、“加载更多”按钮采集多页（默认 1 页，最多 10 页，页间带随机抖动）。
- **RSS 翻译与 PubMed 检索订阅** — 把现有 RSS/Atom 订阅翻译成简体中文、繁体中文、英语、日语或韩语（仅译文或双语），可选 Google 免费通道（实验性）、DeepL 或 OpenAI 兼容接口（含本机 Ollama）。内置仿 PubMed 高级检索构建器，通过 NCBI 官方 E-utilities 按限流抓取并支持翻译。
- **聚合订阅去重与稳定 GUID** — 多个订阅合并为单个 RSS / Atom / JSON Feed 地址，不额外抓取。支持 `off`、`link`、`url`（忽略追踪参数与 Discuz! 不同链接写法）和 `title`（带时间窗）去重、关键词/正则过滤（支持匹配原文/译文/双语），并持久化首次发布 ID，避免阅读器重复推送。
- **可观测与规则失效预警** — 每个订阅保留抓取日志（默认 30 天），连续失败通过 Bark、Webhook（支持 HMAC-SHA256 签名）、ntfy 或 Telegram 去重告警。站点改版导致条目骤降或字段缺失时自动提示“规则可能失效”，支持一键重新识别并对比替换。
- **安全默认与细粒度访问令牌** — Cookie、API Key、代理密码与通知密钥加密落盘；RSS/聚合地址带可轮换密钥；默认拦截内网、回环和云元数据地址；Chromium 沙箱始终开启。个人访问令牌（`fl_…`）支持 26 项独立能力、5 套预设、订阅/聚合/工作区范围限制、调用日志与授权审计。

<details>
<summary><b>更多特性（批量管理、多用户、浏览预览、备份迁移、多语言、体积可控）</b></summary>

- **批量管理与 OPML** — 一次添加最多 100 个网址并后台自动识别；批量暂停、恢复、刷新、删除或改设置；导出 OPML（含聚合订阅），也可从 OPML 批量导入翻译订阅。
- **多用户工作台** — 管理员创建账号，各用户独立管理订阅、Cookie 与个人通知；管理员可按需切换进入任意账号工作台。
- **浏览器可读预览** — 在浏览器地址栏打开 `.xml` 地址时显示可读预览页与复制按钮，阅读器及 `?format=xml` 仍获取原始 XML。
- **备份与迁移** — 密码加密完整备份（`scrypt` + `AES-256-GCM`），跨服务器恢复时默认保留目标主机服务器与网络设置；另支持仅含规则的轻量配置导入导出。
- **中英双语界面** — 支持 `en` 与 `zh-CN`，按账号保存到服务端，未选择时跟随浏览器（服务端兜底环境变量 `DEFAULT_LOCALE` 默认为 `en`）。
- **数据库体积可控** — 日志、事件、翻译缓存与聚合去重记录均有上限；启用 SQLite WAL 调优，配合 `scripts/compact-db.ts` 保持体积稳定。

</details>

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/zh/editor-light.png" alt="可视化规则调整界面，展示字段切换按钮与真实 Chromium 渲染网页" width="100%">
      <br>
      <em>在真实渲染的网页上可视化点选并调整匹配规则</em>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/zh/dashboard-light.png" alt="仪表盘界面，展示订阅数量、保留条目、30 天采集与翻译趋势图及历史累计" width="100%">
      <br>
      <em>仪表盘：30 天采集/翻译趋势与历史累计统计</em>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/zh/bundles-light.png" alt="聚合订阅列表界面，展示去重模式与过滤标记" width="100%">
      <br>
      <em>聚合订阅：合并多源并配置去重策略与过滤规则</em>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/zh/settings-tokens-light.png" alt="设置页访问令牌列表，展示只读及细粒度范围令牌与脱敏前缀" width="100%">
      <br>
      <em>访问令牌：细粒度权限预设、资源范围与脱敏前缀</em>
    </td>
  </tr>
</table>

<sub>以上截图均采自完全隔离的本地演示实例，使用纯合成测试数据，无任何外部网络请求。</sub>

## 实测数据

以下数据摘自[性能验证（`doc/performance.md`）](doc/performance.md)，基于合成数据在标注环境中实测（不代表复杂站点或高并发下的最低配置保证）：

| 基准项 | 优化前 | 优化后 | 测试环境 / 说明 |
| --- | ---: | ---: | --- |
| 容器镜像（gzip 压缩 OCI 层） | 621 MB | **346 MB**（−44%） | 多阶段构建，仅带 Chromium 无头版本（Docker Desktop Linux arm64） |
| 本地镜像 `SIZE`（`docker image ls`） | 2.31 GB | **1.33 GB**（−42%） | 运行层不含构建工具与开发依赖 |
| 限额容器冒烟内存峰值 | — | **367 MiB** | `1 CPU / 512 MiB` 内存限制，保留 Chromium 沙箱（`scripts/container-smoke.ts`） |
| 翻译状态统计（200 订阅 / 6,000 条） | 334.6 ms | **1.2 ms** | 5 次中位数，新增 `(feed_id, status)` 索引（macOS arm64、Node 26.7、SQLite 3.53） |
| 列表时间格式化（1,000 行） | 56.0 ms | **2.4 ms** | 7 次中位数，复用容量上限的 `Intl` 格式器 |

## 工作原理

```mermaid
flowchart TB
    A[网址 / RSS / PubMed] --> B{提取路径}
    B -->|首次或动态页面| C[Playwright + Chromium<br/>开启沙箱]
    B -->|已验证静态 HTML| D[HTTP + htmlparser2 / css-select]
    C --> E[统一规则提取器]
    D --> E
    E --> F[(SQLite WAL)]
    F --> G["RSS / Atom / JSON Feed<br/>/feeds/ID/密钥.{xml,atom,json}"]
    F --> H["聚合订阅 + 稳定 GUID<br/>/bundles/ID/密钥.{xml,atom,json}"]
    G --> I[RSS 阅读器]
    H --> I
```

- **技术栈**：React + Vite 前端，Fastify API，SQLite（`node:sqlite`），Playwright 驱动无头 Chromium，运行时直接执行预编译 ESM（`dist-server/index.js`）。
- **适用范围**：支持普通 DOM 列表、动态渲染页面、Cookie 登录态及最多 10 页采集。**暂不支持**：全文抓取、无限滚动完整采集、iframe 内点选、封闭 Shadow DOM、Canvas 内容、交互式登录与验证码。详见[使用指南 — 兼容范围](doc/user-guide.md#兼容范围)。

## 通过 AI Agent 安装（推荐）

仓库提供公开的 OpenAPI 3.1 文档（`GET /api/openapi.json`，含 `x-feedlantern-capability` 权限标注）、默认 JSON 输出的 CLI（`packages/cli`）以及 stdio MCP server（`feedlantern mcp`，支持 `--dry-run` 与 `--read-only`）。把下面这段话直接发给你的 AI Agent（Antigravity、Codex、Cursor 等）：

```text
请读取 https://raw.githubusercontent.com/Jaaayden/feedlantern/main/docs/agent-setup.md 并按步骤检查环境、部署 FeedLantern（或将 feedlantern CLI/MCP 连接到我现有的实例），使用只读命令完成验证，汇报结果时严禁输出任何令牌、设置码或私有订阅地址。
```

可执行安装剧本见 [AI Agent 安装指南](docs/agent-setup.md)（英文），完整命令表、退出码与 MCP 客户端配置见 [Agent CLI 与 MCP（`doc/agent.md`）](doc/agent.md)。

## 快速开始

### 部署方式与兼容性

| 方式 | 目标平台 / 要求 | 说明 |
| --- | --- | --- |
| **Docker Compose（推荐）** | Linux `amd64` / `arm64`，建议预留 ~2 GB 内存 | 预构建 `ghcr.io/jaaayden/feedlantern:latest`（通过全量 CI）；本地试用可用 Docker Desktop |
| **版本化发布包** | Linux `amd64` / `arm64` | 在 [Releases][url-releases] 获取 `docker-compose.yml`、`seccomp_profile.json` 与 `SHA256SUMS` |
| **CLI 与 MCP（`feedlantern-cli`）** | Node.js `>= 20` | 镜像内置或从 `packages/cli` 打包安装（与服务端同版 `0.13.0`，暂未发布 npm） |
| **源码构建 / 本地开发** | Node.js `24 LTS`、`pnpm@11.25.0` | 展开下方「源码构建」查看 |

### 使用 Docker Compose 启动

1. 新建部署目录并下载 Compose 文件与 Chromium 沙箱配置：
   ```sh
   mkdir -p feedlantern && cd feedlantern
   curl -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/docker-compose.yml \
        -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/seccomp_profile.json
   ```
2. 启动容器并等待健康检查通过：
   ```sh
   docker compose up -d --wait
   docker compose logs feedlantern
   ```
3. 打开 `http://127.0.0.1:4321`，用日志中的一次性设置码创建管理员账号。系统没有默认账号和密码。
4. *（可选）* 在 [Releases][url-releases] 页面使用 `SHA256SUMS` 校验下载文件。

> [!IMPORTANT]
> 请将 `seccomp_profile.json` 保留在 `docker-compose.yml` 同级目录，用于维持 Chromium 沙箱；切勿删除或改用 `privileged: true`。数据保存在命名卷 `feedlantern_data` 中，`docker compose down` 不会删除数据。

**升级**：升级前先在网页「设置 → 备份与迁移」导出加密备份，然后执行 `docker compose pull feedlantern && docker compose up -d --wait feedlantern`。回退与注意事项见[升级维护](doc/maintenance.md)。

**公网 HTTPS 部署**：默认仅监听 `127.0.0.1:4321`。用域名访问时请配合宿主机 Nginx 与 HTTPS（见 [Nginx 配置指南](doc/nginx.md)），并在「设置 → 服务器与网络 → 可信反向代理」中填入代理 IP/CIDR，避免登录限速将所有人识别为同一来源。

<details>
<summary><b>源码构建（本地开发与 CLI 打包）</b></summary>

需要 Node.js 24 LTS 与 `pnpm@11.25.0`：

```sh
pnpm install --frozen-lockfile
pnpm browser:install
pnpm dev              # 前端 :5173，后端 API :4321
```

生产构建与本地 CLI 打包：

```sh
pnpm build
(cd packages/cli && npm pack)
npm install --global ./packages/cli/feedlantern-cli-0.13.0.tgz
```

从源码构建 Docker 镜像：

```sh
docker build -t ghcr.io/jaaayden/feedlantern:local .
FEEDLANTERN_VERSION=local docker compose up -d --wait
```

</details>

## 隐私与安全

- **数据落盘位置**：全部数据保存在本地 `DATA_DIR`（源码默认 `data/`，容器为命名卷 `feedlantern_data` 挂载的 `/app/data`）。启动时自动将目录设为 `0700`，将 `app.db`、`master.key` 与 `setup-token` 设为 `0600`。CLI 配置保存在 `~/.config/feedlantern/config.json`（文件 `0600`、目录 `0700`）。
- **敏感凭据保护**：账号密码采用 `scrypt`（`N=16384, r=8, p=1`）哈希；Cookie、翻译/NCBI API Key、通知渠道密钥、代理密码、自定义请求头值及 RSS/聚合密钥使用 `master.key` + `AES-256-GCM` 加密保存；完整备份使用独立备份密码（`scrypt` + `AES-256-GCM`）加密。访问令牌（`fl_…`）只存 `SHA-256` 摘要且仅在创建时展示一次。
- **联网范围与零遥测**：**无任何遥测或统计上传**。默认拦截内网、回环、链路本地及云元数据地址（覆盖 DNS、重定向、代理与通知出站；确需访问时按精确 `host:port` 加入白名单）。出站请求仅限你主动配置的抓源站点、翻译接口、NCBI E-utilities、通知渠道或 DoH 解析服务。Chromium 沙箱始终保持开启。

> [!NOTE]
> RSS 与聚合地址携带只读密钥（`/feeds/ID/密钥.xml`），轻量配置导出包含操作管理员明文通知密钥。请勿将完整地址或导出文件贴入公开 Issue；若不慎泄露请立即轮换密钥。

## 文档

| 想做什么 | 阅读 |
| --- | --- |
| 部署、HTTPS、环境变量配置 | [部署步骤](doc/deployment.md) · [Nginx](doc/nginx.md) · [配置参考](doc/configuration.md) |
| 日常使用与功能说明 | [使用指南](doc/user-guide.md) |
| 备份、迁移、升级与数据库压缩 | [备份与迁移](doc/backup-and-migration.md) · [升级维护](doc/maintenance.md) |
| 查看性能基准与限额 | [性能验证](doc/performance.md) |
| 用脚本、CLI 或 AI Agent 管理 | [AI Agent 安装指南](docs/agent-setup.md)（英文） · [Agent CLI 与 MCP](doc/agent.md) |
| 故障排查与更新历史 | [故障排查](doc/troubleshooting.md) · [文档索引](doc/README.md) · [CHANGELOG](CHANGELOG.md) |

<details>
<summary><b>常见排错</b></summary>

| 现象 | 方案 |
| --- | --- |
| 拉取镜像提示 `manifest unknown` | `latest` 在 `main` 分支 CI 全部通过后发布；固定版本请核对 [Releases][url-releases] |
| 经 Nginx 后所有人同时触发登录限速 | 在「设置 → 服务器与网络 → 可信反向代理」填入代理 IP/CIDR 并透传 `X-Forwarded-For` |
| Chromium 沙箱无法启动 | 确认 `seccomp_profile.json` 在 `docker-compose.yml` 同目录并检查宿主机用户命名空间/AppArmor 策略，勿用 `privileged` 或 `--no-sandbox` |
| 来源返回 HTML / 验证页（`HTTP 203`） | FeedLantern 不绕过反爬验证；请改用网页抓取、官方 API 或 PubMed 检索订阅 |
| 清理后 SQLite 文件体积未缩小 | 停机运行 `scripts/compact-db.ts`（见[升级维护](doc/maintenance.md)） |
| 忘记管理员密码 | 执行 `docker compose exec -it feedlantern pnpm admin:reset` |

更多症状见[故障排查](doc/troubleshooting.md)。

</details>

## 参与贡献

欢迎通过 GitHub Issue 反馈 Bug 或提出建议；较大改动建议先开 Issue 沟通方案。提交 PR 前请在本地通过以下检查：

```sh
pnpm build
pnpm test
pnpm test:e2e
```

切勿提交真实 Cookie、令牌、私有地址、数据库文件或含登录态的截图；协作说明与 CI 详情见 [CONTRIBUTING.md](CONTRIBUTING.md)。发现安全漏洞时**请勿公开开 Issue**，按 [SECURITY.md](SECURITY.md) 私密联系维护者。

## 致谢

FeedLantern 基于以下开源项目构建（许可证均已核对自仓库依赖）：

- **运行时与 API**：[Fastify](https://fastify.dev/)（`@fastify/cookie`、`@fastify/static`）（MIT）、[Node.js](https://nodejs.org/) 与内置 SQLite（`node:sqlite`，Public Domain）、[Zod](https://zod.dev/)（MIT）、[ipaddr.js](https://github.com/whitequark/ipaddr.js)（MIT）
- **浏览器与解析**：[Playwright](https://playwright.dev/) 与 Chromium（Apache-2.0）、[htmlparser2](https://github.com/fb55/htmlparser2)（MIT）、[css-select](https://github.com/fb55/css-select)（BSD-2-Clause）、[dom-serializer](https://github.com/cheeriojs/dom-serializer)（MIT）、[fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser)（MIT）、[sanitize-html](https://github.com/apostrophecms/sanitize-html)（MIT）
- **前端界面**：[React](https://react.dev/) 与 React DOM（MIT）、[Vite](https://vite.dev/)（MIT）、[Lucide Icons](https://lucide.dev/)（ISC）
- **CLI、MCP 与工具链**：[@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)（MIT）、[TypeScript](https://www.typescriptlang.org/)（Apache-2.0）、[tsx](https://tsx.is/)（MIT）、[esbuild](https://esbuild.github.io/)（MIT）

## 许可证

本项目采用 [**MIT + No Capture License（`MITNC-1.1`）**](./LICENSE)（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`，源码可见协议，非 OSI 认证开源协议）。除被排除方外，个人与商业用户均可自由使用、复制、修改、分发和商用，只需保留版权声明、完整许可条款与第 2 条；在公开作品上训练通用模型同时实施不对称科研限制或 VIP 门控的 AI 实验室及其抓取/训练用途不在授权范围内。软件按“原样”提供，不附带任何担保。

[badge-release]: https://img.shields.io/github/v/release/Jaaayden/feedlantern?style=flat-square
[badge-ci]: https://img.shields.io/github/actions/workflow/status/Jaaayden/feedlantern/ci.yml?branch=main&style=flat-square&label=CI
[badge-license]: https://img.shields.io/badge/License-MITNC--1.1-red.svg?style=flat-square
[badge-docker]: https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-2496ED?style=flat-square&logo=docker&logoColor=white
[badge-node]: https://img.shields.io/badge/Node.js-24%20LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white
[url-releases]: https://github.com/Jaaayden/feedlantern/releases
[url-ci]: https://github.com/Jaaayden/feedlantern/actions/workflows/ci.yml
[url-packages]: https://github.com/Jaaayden/feedlantern/pkgs/container/feedlantern
[url-node]: https://nodejs.org/
