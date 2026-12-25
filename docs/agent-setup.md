# AI Agent Setup Guide

This playbook is written for AI coding agents (Antigravity, Codex, Cursor, etc.) and operators who want to deploy FeedLantern, connect the `feedlantern` CLI or MCP server, and verify the instance safely.

For the full CLI command reference, exit codes, PubMed workflows, and MCP tool table, see [Agent CLI & MCP (`doc/agent.md`)](../doc/agent.md) (Chinese).

## Safety Boundaries (Read First)

- **Never leak secrets**: Do not print, commit, or paste setup codes, `fl_…` access tokens, private feed/bundle URLs (`/feeds/:id/:key.xml`, `/bundles/:id/:key.xml`), cookies, backup passwords, or `master.key`.
- **Keep the Chromium sandbox enabled**: Never remove `seccomp_profile.json`, add `privileged: true`, or pass `--no-sandbox`.
- **Use least-privilege tokens**: Prefer fine-grained policies (`observer`, `refresh`, `editor`, `automation`, or custom capabilities with `feedIds`/`bundleIds` scopes) over unrestricted tokens. Omit `links:read` unless the agent needs private `feedUrl`/`bundleUrl` values.
- **Dry-run before mutating**: Every CLI write command accepts `--dry-run` (prints planned requests with redacted `Authorization`). Destructive commands require `--yes` (`-y`).

## 1. Detect Prerequisites

Run read-only checks first:

```sh
uname -s -m
docker version
docker compose version
docker info --format '{{.MemTotal}}'
```

Requirements for Docker deployment:
- **OS / Arch**: Linux `amd64` or `arm64` (Docker Desktop works for local evaluation).
- **Tools**: Docker Engine and the Compose plugin (`docker compose`).
- **Memory**: Allow about 2 GB on hosts running multiple sites or concurrent fetches (a minimal single-feed smoke test passed at 512 MiB; see [Performance](../doc/performance.md)).
- **From source / CLI only**: Node.js 24 LTS and `pnpm@11.25.0` for the server; Node.js 20+ for `packages/cli` (`feedlantern-cli`).

## 2. Deploy FeedLantern (Docker Compose, Recommended)

Create an isolated directory (do not touch existing data volumes without explicit approval):

```sh
mkdir -p feedlantern
cd feedlantern
curl -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/docker-compose.yml \
     -fLO https://raw.githubusercontent.com/Jaaayden/feedlantern/main/seccomp_profile.json
docker compose up -d --wait
```

Verify the container is healthy without exposing secrets in logs you quote:

```sh
docker compose ps
curl -fsS http://127.0.0.1:4321/api/auth/status
```

To complete first-run setup:
1. Read the one-time setup code locally via `docker compose logs feedlantern` (do **not** paste the code into public chats or tickets).
2. Open `http://127.0.0.1:4321` in a browser and create the administrator account. There is no default password.
3. For public HTTPS access behind Nginx, follow [Deployment](../doc/en/deployment.md) and [Nginx](../doc/nginx.md) (Chinese), and add the proxy IP/CIDR to **Settings → Server & network → Trusted reverse proxies**.

### Alternative: Check or Build From Source

```sh
node -v   # >= 24.0.0
pnpm -v   # 11.25.0 (pinned in package.json)
pnpm install --frozen-lockfile
pnpm browser:install
pnpm build
```

For isolated local development, set `DATA_DIR` and `PORT` (default `http://127.0.0.1:4321`, Vite dev UI `http://127.0.0.1:5173`).

## 3. Connect `feedlantern` CLI & MCP

The CLI package lives at `packages/cli` (`feedlantern-cli`, version matched to the server; currently `0.13.0`, not yet published to npm).

Option A — Run the prebuilt CLI inside the Docker container:

```sh
docker compose exec \
  -e FEEDLANTERN_URL=http://127.0.0.1:4321 \
  -e FEEDLANTERN_TOKEN="$FEEDLANTERN_TOKEN" \
  feedlantern node packages/cli/dist/feedlantern.js health
```

Option B — Pack and install locally from a source checkout:

```sh
pnpm install --frozen-lockfile && pnpm build
(cd packages/cli && npm pack)
npm install --global ./packages/cli/feedlantern-cli-0.13.0.tgz
```

### Authenticate Without Shell History Leaks

Ask the user to create a personal access token in **Settings → Access tokens** (e.g., `observer` for read-only inspection, or `editor` scoped to specific feeds). Then store it in the owner-only config file (`~/.config/feedlantern/config.json`, mode `0600`, directory `0700`; Windows: `%APPDATA%\feedlantern\config.json`):

```sh
printf '%s' "$FEEDLANTERN_TOKEN" | feedlantern login --server http://127.0.0.1:4321 --token-stdin
```

Connection resolution order: `--server` flag → `FEEDLANTERN_URL` / `FEEDLANTERN_TOKEN` environment variables → config file (`FEEDLANTERN_CONFIG` or `XDG_CONFIG_HOME`).

### Wire Up MCP (Optional)

Add a standard stdio MCP server entry to your MCP client configuration (read-only example):

```json
{
  "mcpServers": {
    "feedlantern-readonly": {
      "command": "feedlantern",
      "args": ["mcp", "--read-only"],
      "env": {
        "FEEDLANTERN_URL": "http://127.0.0.1:4321",
        "FEEDLANTERN_TOKEN": "fl_xxxxxxxx"
      }
    }
  }
}
```

With a fine-grained token, `feedlantern mcp` automatically hides tools the token is not allowed to call. If you already ran `feedlantern login`, you can omit the `env` block.

## 4. Machine-Readable API Contract

- **OpenAPI 3.1**: `GET /api/openapi.json` (public, no authentication required). Inspect `x-feedlantern-access`, `x-feedlantern-token`, and `x-feedlantern-capability` on each operation.
- **CLI Output**: Single-line JSON on stdout by default (`--pretty` for indented JSON, `--table` for human tables). Errors go to stderr as `{"error": {"code", "status", "message", "hint"}}` with exit codes `0`–`7` (auth/permission/scope denial is `3`).
- **Locale note**: The web UI and server API messages support `en` and `zh-CN`; the CLI help text (`feedlantern help`) is currently in Chinese while JSON keys, error codes, and command names are English.

## 5. Read-Only Verification Checklist

Run these read-only checks after connecting (none modify feeds or leak token secrets):

```sh
feedlantern config          # Shows server URL, profile, and masked token source
feedlantern health          # Verifies reachability, latency, version, and compatibility
feedlantern whoami          # Verifies owner, policy/scope, expiry, and major.minor match
feedlantern feeds list      # Lists visible feeds (private URLs omitted without links:read)
feedlantern bundles list    # Lists visible bundles
feedlantern tokens logs     # Reviews this token's recent API call audit log
```

Check that `compatible` is `true` in `health`/`whoami`. On `0.x` releases, CLI and server must share the same `major.minor` version.

## 6. Troubleshooting

| Symptom | Cause / Fix |
| --- | --- |
| `docker` connection refused | Start Docker Engine (`docker info`) before running Compose |
| Chromium sandbox fails to launch | Confirm `seccomp_profile.json` is present alongside `docker-compose.yml` and host allows user namespaces (see [Troubleshooting](../doc/troubleshooting.md)) |
| Everyone hits login rate limits behind Nginx | Add the reverse proxy IP/CIDR in **Settings → Server & network → Trusted reverse proxies** |
| CLI exits with code `3` (`permission_denied` / `scope_denied`) | Token lacks the required capability or target feed/bundle ID is outside its scope; inspect `requiredPermission` in stderr JSON |
| CLI exits with code `4` (`source_not_feed`) | Target URL returned HTML or a bot-check page instead of RSS/Atom; do not bypass verification pages — use a web feed or PubMed search feed instead |
| `health` reports `compatible: false` | Rebuild/reinstall `packages/cli` from the same release tag as the running server |
| Port `4321` already in use | Change the host mapping in `docker-compose.yml` (keep container port `4321` and bind `127.0.0.1`) |
