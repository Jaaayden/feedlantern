<div align="center">

<img src="public/favicon.svg" width="96" height="96" alt="FeedLantern logo">

# FeedLantern

**Turn any web page into an RSS feed — self-hosted, visual, and kept on your own server.**

[![Latest Release][badge-release]][url-releases]
[![CI][badge-ci]][url-ci]
[![License: MITNC-1.1][badge-license]](LICENSE)
[![Docker GHCR][badge-docker]][url-packages]
[![Node.js 24 LTS][badge-node]][url-node]

**English** | [简体中文](README.zh-CN.md)

[Features](#highlights) · [Screenshots](#screenshots) · [Benchmarks](#benchmarks) · [AI Agent Setup](#setup-with-an-ai-agent-recommended) · [Quick Start](#quick-start) · [Privacy & Security](#privacy--security) · [Docs](#documentation) · [License](#license)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/hero-dark.png">
  <img src="docs/screenshots/en/hero-light.png" alt="FeedLantern feed list showing web page feeds, bilingual RSS translations, paused status, filters, and OPML export" width="960">
</picture>

<br>
<em>All feeds view with web-to-RSS sources, bilingual RSS translations, filters, and light/dark theme support (synthetic demo data).</em>

</div>

---

Enter a URL and FeedLantern finds the article list; if it guesses wrong, click on the page to adjust the rule. Previews, batch detection, and scheduled refreshes share one extraction path, producing clean RSS 2.0, Atom 1.0, and JSON Feed 1.1 addresses for any reader.

## Highlights

- **Web page to RSS with static fast path** — Renders dynamic pages, lazy loading, and cookie sign-ins in a real Chromium browser; once a static HTML extraction matches Chromium output strictly, subsequent refreshes skip launching the browser and fall back automatically if the page changes.
- **Visual rule adjustment & pagination** — Click items on the live rendered page (or edit CSS selectors) and widen/narrow with arrow keys. Supports multi-page collection via “Next page” links/buttons, URL templates, or “Load more” buttons (up to 10 pages, with random jitter).
- **RSS translation & PubMed searches** — Translate existing RSS/Atom feeds into Simplified/Traditional Chinese, English, Japanese, or Korean (translation-only or bilingual) using Google Translate (free, experimental), DeepL, or any OpenAI-compatible API (including local Ollama). Also includes a PubMed search builder backed by NCBI E-utilities within official rate limits.
- **Bundles with deduplication & stable GUIDs** — Merge multiple feeds into one RSS, Atom, or JSON Feed without extra fetching. Configurable deduplication (`off`, `link`, `url` ignoring tracking parameters, or `title` with a day window), item filters (include/exclude/regex, matching original/translated/both), and persistent first-seen item IDs keep readers from flagging duplicates as new.
- **Observability & rule health warnings** — Every feed keeps a fetch log (30 days by default) and sends deduplicated failure alerts via Bark, Webhook (with HMAC-SHA256 signing), ntfy, or Telegram. Sudden drops in item count or missing/duplicate fields trigger rule health warnings with one-click re-detection and side-by-side comparison.
- **Safe defaults & fine-grained access tokens** — Cookies, API keys, proxy credentials, and notification secrets are encrypted at rest; RSS/bundle URLs carry rotatable keys; private/loopback/cloud-metadata addresses are blocked by default; and the Chromium sandbox stays on. Personal access tokens (`fl_…`) support 26 granular capabilities, 5 presets, feed/bundle/workspace scopes, call logs, and authorization audit logs.

<details>
<summary><b>More features (bulk ops, multi-user, preview, backups, i18n, bounded storage)</b></summary>

- **Bulk management & OPML** — Add up to 100 URLs at once with background auto-detection; bulk pause, resume, refresh, delete, or update settings; export OPML (including bundles) or import OPML to create translated feeds.
- **Multi-user workspaces** — Administrators create accounts with isolated feeds, cookies, and notification channels, and can switch into any account's workspace when needed.
- **Readable browser preview** — Opening a `.xml` feed address in a browser renders a clean page with recent items and a copy button (raw XML stays available to readers and via `?format=xml`).
- **Backup & migration** — Password-encrypted full backups (`scrypt` + `AES-256-GCM`), cross-server restore (preserving the target host's server/network settings by default), and lightweight rule-only config export/import.
- **Bilingual UI** — English (`en`) and Simplified Chinese (`zh-CN`), stored per account and defaulting to browser preference when unset (server fallback `DEFAULT_LOCALE`, default `en`).
- **Bounded database size** — Logs, events, translation caches, and bundle ID memories are capped automatically; SQLite WAL tuning and `scripts/compact-db.ts` keep storage predictable.

</details>

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/en/editor-light.png" alt="Visual rule adjustment screen with field buttons and live rendered web page" width="100%">
      <br>
      <em>Visual rule adjustment on a live Chromium-rendered page</em>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/en/dashboard-light.png" alt="Dashboard showing active feeds, retained items, 30-day collection and translation charts, and lifetime totals" width="100%">
      <br>
      <em>Dashboard with 30-day activity trends and lifetime counters</em>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/en/bundles-light.png" alt="Bundles view listing combined feeds with deduplication modes and filter badges" width="100%">
      <br>
      <em>Bundles merging feeds with tracking-free dedupe &amp; filters</em>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/en/settings-tokens-light.png" alt="Settings Access tokens page displaying read-only and fine-grained scoped tokens with masked prefixes" width="100%">
      <br>
      <em>Fine-grained API tokens with scoped presets &amp; masked prefixes</em>
    </td>
  </tr>
</table>

<sub>All screenshots were captured from an isolated local demo instance using purely synthetic fixture data and no external network requests.</sub>

## Benchmarks

Measurements recorded in [Performance (`doc/performance.md`)](doc/performance.md) using synthetic data on the stated hardware — not a guarantee for complex sites or heavy concurrency:

| Benchmark | Before | After | Environment / Notes |
| --- | ---: | ---: | --- |
| Container image (gzipped OCI layers) | 621 MB | **346 MB** (−44%) | Multi-stage build, headless Chromium shell only (Docker Desktop Linux arm64) |
| Local image `SIZE` (`docker image ls`) | 2.31 GB | **1.33 GB** (−42%) | Build tools &amp; dev dependencies excluded from runtime layer |
| Minimal smoke-test peak memory | — | **367 MiB** | `1 CPU / 512 MiB` RAM limit, Chromium sandbox on (`scripts/container-smoke.ts`) |
| Translation status stats (200 feeds / 6k rows) | 334.6 ms | **1.2 ms** | Median of 5 runs after `(feed_id, status)` index (macOS arm64, Node 26.7, SQLite 3.53) |
| Time formatting (1,000 list rows) | 56.0 ms | **2.4 ms** | Median of 7 runs reusing bounded `Intl` formatters |

## How It Works

```mermaid
flowchart TB
    A[Source URL / RSS / PubMed] --> B{Extraction path}
    B -->|First fetch or JS page| C[Playwright + Chromium<br/>sandboxed]
    B -->|Verified static HTML| D[HTTP + htmlparser2 / css-select]
    C --> E[Unified rule extractor]
    D --> E
    E --> F[(SQLite WAL)]
    F --> G["RSS / Atom / JSON Feed<br/>/feeds/ID/KEY.{xml,atom,json}"]
    F --> H["Bundles + stable GUIDs<br/>/bundles/ID/KEY.{xml,atom,json}"]
    G --> I[RSS reader]
    H --> I
```

- **Stack**: React + Vite web UI, Fastify API, SQLite (`node:sqlite`), Playwright driving headless Chromium, and precompiled ESM server runtime (`dist-server/index.js`).
- **Scope**: Works with ordinary DOM lists, JS-rendered pages, cookie sign-ins, and up to 10 paginated pages. **Not supported yet**: full-article fetching, complete infinite-scroll capture, picking inside iframes, closed Shadow DOM, canvas content, and interactive sign-ins/CAPTCHAs. Details in [User guide — Scope](doc/en/user-guide.md#scope).

## Setup with an AI Agent (Recommended)

FeedLantern ships an OpenAPI 3.1 contract (`GET /api/openapi.json` with `x-feedlantern-capability` annotations), a JSON-first CLI (`packages/cli`), and a stdio MCP server (`feedlantern mcp`) with `--dry-run` and `--read-only` modes. Copy this prompt into your AI agent (Antigravity, Codex, Cursor, etc.):

```text
Read https://raw.githubusercontent.com/Jaaayden/feedlantern/main/docs/agent-setup.md and follow it step by step to check prerequisites, deploy FeedLantern (or connect the feedlantern CLI/MCP to my existing instance), verify with read-only commands, and report status without exposing any tokens, setup codes, or private feed URLs.
```

See [AI Agent Setup Guide](docs/agent-setup.md) for the runnable playbook, and [Agent CLI & MCP (`doc/agent.md`)](doc/agent.md) (Chinese) for the full command reference, exit codes, and MCP client configs.

## Quick Start

### Deployment & Compatibility

| Method | Target / Requirement | Notes |
| --- | --- | --- |
| **Docker Compose (recommended)** | Linux `amd64` / `arm64`, ~2 GB RAM recommended | Prebuilt `ghcr.io/jaaayden/feedlantern:latest` (CI-verified); Docker Desktop works locally |
| **Versioned release bundle** | Linux `amd64` / `arm64` | Download `docker-compose.yml`, `seccomp_profile.json`, and `SHA256SUMS` from [Releases][url-releases] |
| **CLI & MCP (`feedlantern-cli`)** | Node.js `>= 20` | Bundled in container or packed from `packages/cli` (matches server `0.13.0`; not yet on npm) |
| **Source / local dev** | Node.js `24 LTS`, `pnpm@11.25.0` | Expand **Build from source** below |

### Start with Docker Compose

1. Create a deployment directory and download the Compose file and Chromium sandbox profile:
   ```sh
   mkdir -p feedlantern && cd feedlantern
   curl -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/docker-compose.yml \
        -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/seccomp_profile.json
   ```
2. Start the container and wait for the health check:
   ```sh
   docker compose up -d --wait
   docker compose logs feedlantern
   ```
3. Open `http://127.0.0.1:4321` and create the administrator account using the one-time setup code printed in the logs. There is no default account or password.
4. *(Optional)* Verify release downloads against `SHA256SUMS` on the [Releases][url-releases] page.

> [!IMPORTANT]
> Keep `seccomp_profile.json` next to `docker-compose.yml` — it preserves the Chromium sandbox. Do not delete it or enable `privileged: true`. Data persists in the named Docker volume `feedlantern_data`; `docker compose down` does not delete it.

**Upgrading**: Export an encrypted backup in **Settings → Backup & migration**, then run `docker compose pull feedlantern && docker compose up -d --wait feedlantern`. See [Maintenance](doc/maintenance.md) (Chinese) for rollback caveats.

**Exposing via HTTPS**: FeedLantern binds to `127.0.0.1:4321` by default. Put Nginx with HTTPS in front of it ([Nginx guide](doc/nginx.md), Chinese) and add the proxy IP/CIDR under **Settings → Server & network → Trusted reverse proxies** so login rate limiting sees real client IPs.

<details>
<summary><b>Build from source (local development & CLI packaging)</b></summary>

Requires Node.js 24 LTS and `pnpm@11.25.0`:

```sh
pnpm install --frozen-lockfile
pnpm browser:install
pnpm dev              # Web UI on :5173, API on :4321
```

Production build and local CLI package:

```sh
pnpm build
(cd packages/cli && npm pack)
npm install --global ./packages/cli/feedlantern-cli-0.13.0.tgz
```

For Docker builds from source:

```sh
docker build -t ghcr.io/jaaayden/feedlantern:local .
FEEDLANTERN_VERSION=local docker compose up -d --wait
```

</details>

## Privacy & Security

- **Where data lives**: All state is stored locally in `DATA_DIR` (`data/` from source, `/app/data` in the Docker named volume `feedlantern_data`). On startup, the directory is locked to `0700` and `app.db`, `master.key`, and `setup-token` are locked to `0600`. CLI config lives at `~/.config/feedlantern/config.json` (`0600`, directory `0700`).
- **How secrets are protected**: Account passwords use `scrypt` (`N=16384, r=8, p=1`). Cookies, translation/NCBI API keys, notification secrets, proxy credentials, custom header values, and feed/bundle keys are encrypted with `master.key` using `AES-256-GCM`. Full backups are encrypted with a user-supplied backup password (`scrypt` + `AES-256-GCM`). Personal access tokens (`fl_…`) store only a `SHA-256` digest and are shown once on creation.
- **Network boundaries & zero telemetry**: FeedLantern sends **no telemetry or analytics**. Private, loopback, link-local, and cloud-metadata addresses are blocked across DNS, redirects, proxies, and notification channels by default (allow exact `host:port` entries explicitly only when needed). Outbound traffic occurs only for the feeds, translation services, NCBI E-utilities, notification channels, or DNS-over-HTTPS resolver you configure. The Chromium sandbox remains enabled.

> [!NOTE]
> Feed and bundle URLs carry read-only keys (`/feeds/ID/KEY.xml`), and lightweight config exports include the exporting administrator's notification secrets in plain text. Rotate keys if shared unintentionally, and never paste secrets into public issues.

## Documentation

| I want to… | Read |
| --- | --- |
| Deploy, set up HTTPS, configure env vars | [Deployment](doc/en/deployment.md) · [Nginx](doc/nginx.md) (Chinese) · [Configuration](doc/en/configuration.md) |
| Use FeedLantern day to day | [User guide](doc/en/user-guide.md) |
| Back up, migrate, upgrade, compact SQLite | [Backup & migration](doc/backup-and-migration.md) (Chinese) · [Maintenance](doc/maintenance.md) (Chinese) |
| Inspect benchmarks & limits | [Performance](doc/performance.md) (Chinese) |
| Automate with scripts, CLI, or MCP | [AI Agent Setup](docs/agent-setup.md) · [Agent CLI & MCP](doc/agent.md) (Chinese) |
| Fix problems or read release history | [Troubleshooting](doc/troubleshooting.md) (Chinese) · [Full index](doc/README.md) · [CHANGELOG](CHANGELOG.md) |

<details>
<summary><b>Common troubleshooting</b></summary>

| Symptom | Fix |
| --- | --- |
| `manifest unknown` when pulling image | `latest` is published only after `main` CI passes; check [Releases][url-releases] for pinned tags |
| Everyone hits login rate limits behind Nginx | Add the proxy IP/CIDR to **Settings → Server & network → Trusted reverse proxies** and forward `X-Forwarded-For` |
| Chromium sandbox fails to launch | Keep `seccomp_profile.json` beside `docker-compose.yml` and check host user-namespace / AppArmor policy; do not use `privileged` or `--no-sandbox` |
| Source returned HTML / bot-check page (`HTTP 203`) | FeedLantern does not bypass anti-bot challenges; use a web feed, official API, or PubMed search feed instead |
| SQLite file stays large after cleanup | Run `scripts/compact-db.ts` while stopped (see [Maintenance](doc/maintenance.md), Chinese) |
| Forgot administrator password | Run `docker compose exec -it feedlantern pnpm admin:reset` |

More symptoms and solutions: [Troubleshooting](doc/troubleshooting.md) (Chinese).

</details>

## Contributing

Bug reports and suggestions are welcome via GitHub Issues — for larger changes, open an issue first to discuss scope. Before opening a pull request, run:

```sh
pnpm build
pnpm test
pnpm test:e2e
```

Never commit real cookies, tokens, private URLs, databases, or screenshots of authenticated pages. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines and CI details. For security vulnerabilities, **do not open a public issue** — follow the private reporting instructions in [SECURITY.md](SECURITY.md).

## Acknowledgements

FeedLantern builds on these open-source projects (licenses verified from repository dependencies):

- **Runtime & API**: [Fastify](https://fastify.dev/) (`@fastify/cookie`, `@fastify/static`) (MIT), [Node.js](https://nodejs.org/) &amp; built-in SQLite (`node:sqlite`, Public Domain), [Zod](https://zod.dev/) (MIT), [ipaddr.js](https://github.com/whitequark/ipaddr.js) (MIT)
- **Browser & parsing**: [Playwright](https://playwright.dev/) &amp; Chromium (Apache-2.0), [htmlparser2](https://github.com/fb55/htmlparser2) (MIT), [css-select](https://github.com/fb55/css-select) (BSD-2-Clause), [dom-serializer](https://github.com/cheeriojs/dom-serializer) (MIT), [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) (MIT), [sanitize-html](https://github.com/apostrophecms/sanitize-html) (MIT)
- **Web UI**: [React](https://react.dev/) &amp; React DOM (MIT), [Vite](https://vite.dev/) (MIT), [Lucide Icons](https://lucide.dev/) (ISC)
- **CLI, MCP & tooling**: [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) (MIT), [TypeScript](https://www.typescriptlang.org/) (Apache-2.0), [tsx](https://tsx.is/) (MIT), [esbuild](https://esbuild.github.io/) (MIT)

## License

Licensed under the [**MIT + No Capture License (`MITNC-1.1`)**](./LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`, source-available — not OSI Open Source). Anyone except an Excluded Party may freely use, copy, modify, distribute, and use this software commercially, provided copyright, license notices, and Section 2 remain intact; AI labs that train on public works while applying asymmetric research restrictions or VIP gating are excluded from license rights and text-and-data-mining uses. Provided "as is", without warranty.

[badge-release]: https://img.shields.io/github/v/release/Jaaayden/feedlantern?style=flat-square
[badge-ci]: https://img.shields.io/github/actions/workflow/status/Jaaayden/feedlantern/ci.yml?branch=main&style=flat-square&label=CI
[badge-license]: https://img.shields.io/badge/License-MITNC--1.1-red.svg?style=flat-square
[badge-docker]: https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-2496ED?style=flat-square&logo=docker&logoColor=white
[badge-node]: https://img.shields.io/badge/Node.js-24%20LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white
[url-releases]: https://github.com/Jaaayden/feedlantern/releases
[url-ci]: https://github.com/Jaaayden/feedlantern/actions/workflows/ci.yml
[url-packages]: https://github.com/Jaaayden/feedlantern/pkgs/container/feedlantern
[url-node]: https://nodejs.org/
