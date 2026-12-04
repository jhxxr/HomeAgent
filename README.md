<p align="center">
  <img src="public/icon.png" width="128" height="128" alt="HomeAgent logo">
</p>

<h1 align="center">HomeAgent</h1>

<p align="center">
  <strong>Connect AI agents to your own development machines.</strong><br>
  Self-hosted MCP relay · Outbound local execution · Fine-grained permissions
</p>

<p align="center">
  <a href="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml"><img src="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/homeagent-server"><img src="https://img.shields.io/npm/v/homeagent-server?label=server&amp;color=0755ff" alt="Server npm version"></a>
  <a href="https://www.npmjs.com/package/homeagent-runner"><img src="https://img.shields.io/npm/v/homeagent-runner?label=runner&amp;color=0755ff" alt="Runner npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-147a57" alt="MIT License"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.14-339933" alt="Node.js 24.14 or newer"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#ai-prompting-guide">Prompt Guide</a> ·
  <a href="#remote-assist">Remote Assist</a> ·
  <a href="#mcp-tools">MCP Tools</a> ·
  <a href="docs/DEPLOYMENT.md">Deployment</a> ·
  <a href="docs/CLIENTS.md">AI Clients</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

**HomeAgent v2** combines a durable event control plane with local Claude Code, Codex and Pi CLI execution. The Server manages timers, session pointers, shared memory, approvals and acknowledged notifications; [MCP](https://modelcontextprotocol.io) exposes five asynchronous delegation tools.

Lightweight **Runners** connect outbound over authenticated WebSockets (`WSS`) to your self-hosted **HomeAgent Server** and launch locally signed-in Claude Code, Codex, or Pi CLI tools to perform permitted work—without opening inbound firewall ports on developer machines. In local CLI mode, HomeAgent needs no Server model API key: full conversations stay with the CLI, while the control plane retains session pointers, progress summaries, and diff statistics.

> **v2 source branch:** the Server owns background wakeups; task claims, leases and Kanban are removed. [Configure and run v2 from this checkout](docs/RUNTIME.md). This change has not published npm packages; release installation instructions below refer to published packages.

## Key Features

| Your Infrastructure, Your Control | Built for Real-World Development |
| --- | --- |
| **Self-Hosted Control Plane**: Run the Server, embedded SQLite database, and audit trail on your own VPS or local network. | **Local CLI Orchestration**: Isolated worktrees, native session resume, engine handoffs, follow-ups and exact-action approvals. |
| **Outbound-Only Runners**: Connect Linux and Windows machines over authenticated `WSS` without port forwarding or inbound exposure. | **Observable Process Jobs**: Short commands return inline; long tasks support waiting, rolling output tails, standard input, and process-tree termination. |
| **Two-Layer Permissions**: Combine per-device capability limits with per-client OAuth / token scopes, plus temporary minute-level elevation. | **Safe Git Workflows**: Inspect status and diffs, commit explicit file paths without disturbing unrelated staged changes, and gate `fetch` / `pull` / `push` separately. |

## Architecture

```mermaid
flowchart TB
    Clients["Claude / ChatGPT / Cursor"] -->|"HTTPS · MCP · OAuth / Bearer"| Server["HomeAgent Server"]
    Server --- Console["Dashboard · SQLite · Audit Log"]
    Server --- Runtime["Events · Timers · Approvals · Memory · Outbox"]
    Server -->|"Run dispatch over established WSS"| Runner["Linux / Windows Runner"]
    Runner --> Harness["Locally signed-in Claude Code / Codex / Pi"]
    Harness --- Worktree["Project worktree"]
```

- **Protocol Compatibility**: Built on the official MCP SDK v2 (`Streamable HTTP` at `/mcp`), supporting both `2026-07-28` discovery/envelopes and `2025` legacy protocol clients.
- **Authentication**: Supports Web Dashboard sign-in via admin password or [XAuth](https://github.com/jhxxr/XAuth) OIDC (binding the first XAuth account as the sole administrator), plus OAuth 2.1 authorization-code flow with `S256` PKCE, scoped Personal Access Tokens (`Bearer`), and one-time browser or pairing-code device enrollment.
- **Branch Scope**: **v2.0.0** supports a single administrator, exact workspace scopes, local CLI execution, automatic isolated worktrees, session resume, persistent approval recovery and multiple devices/projects. CLI output uses JSON/RPC pipes; see [runtime configuration and validation limits](docs/RUNTIME.md).

## Interface Preview

The current Dashboard centers on pending approvals, event and session timelines, shared memory, and timers. Device permissions, execution records, and topology views remain available; the screenshot below shows the earlier topology-focused layout.

![HomeAgent widescreen Dashboard: live client-to-MCP-to-Runner topology, jobs, permissions, and audit stream](docs/screenshots/dashboard.png)

*Screenshots are rendered in a real browser against an isolated local demo environment. The current Web Dashboard UI text is in Simplified Chinese.*

<details>
<summary><strong>View mobile topology layout</strong></summary>

On mobile screens, a compact topology keeps clients, the central MCP Server, and Runners on a single screen with live call paths and activity indicators. Tap any node to inspect or edit its settings.

<img src="docs/screenshots/dashboard-mobile.png" width="360" alt="HomeAgent mobile Dashboard: compact live client-to-MCP-to-Runner topology">

</details>

<details>
<summary><strong>View device permissions &amp; job output views</strong></summary>

**Device Permissions** · Configure project directories, access presets, command allowlists, Git switches, and temporary grant durations directly in the browser.

![Device permission settings: project paths, development access, and Git permissions](docs/screenshots/permissions.png)

**Jobs & Output** · Filter running or completed jobs, inspect execution metadata, and read bounded command output.

![Job management: execution records and test output](docs/screenshots/jobs.png)

</details>

## Quick Start

HomeAgent is published as two separate npm packages:

| Component | npm Package | CLI Command | Where to Install |
| --- | --- | --- | --- |
| **Server & Web Dashboard** | `homeagent-server` | `homeagent-server` | Your VPS, homelab server, or local machine |
| **Outbound Runner** | `homeagent-runner` | `homeagent` | Each Linux or Windows development machine |

| Deployment Scenario | Recommended Approach |
| --- | --- |
| Public Linux server (24/7) | Docker Compose + custom domain + automatic Caddy HTTPS |
| Local trial or existing Node.js host | Global npm install (`homeagent-server`) |
| Existing Nginx / Caddy reverse proxy | Bind Server to `127.0.0.1:3210` behind your proxy |

Follow this sequence: **1. Deploy the Server → 2. Pair a Runner → 3. Connect an AI Client**.

### 1. Deploy the Server

#### Option A: Docker Compose with Caddy (Recommended for a Linux VPS)

Requires Docker Engine, Docker Compose v2, and Git. Point your domain's DNS record to the server and open inbound TCP ports `80` and `443`. Replace `mcp.example.com` below with your own domain:

```sh
git clone --branch v0.5.1 --depth 1 https://github.com/jhxxr/HomeAgent.git
cd HomeAgent

# Generate random ADMIN_PASSWORD and SESSION_SECRET in .env without installing Node.js on the host
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work \
  node:24.22.1-bookworm-slim node scripts/init.mjs
```

Edit `.env`—keep the generated `ADMIN_PASSWORD` and `SESSION_SECRET`, and set your public domain:

```dotenv
PUBLIC_URL=https://mcp.example.com
DOMAIN=mcp.example.com
TRUST_PROXY_HOPS=1
```

Build and start the stack:

```sh
docker compose --profile proxy up -d --build
docker compose --profile proxy ps
curl --fail https://mcp.example.com/health
```

Caddy automatically provisions TLS certificates and proxies HTTP and WebSocket traffic. Open `https://mcp.example.com` and sign in with `ADMIN_PASSWORD` from `.env`. Port `3210` binds only to `127.0.0.1` on the host, and SQLite data persists in the `server-data` Docker volume. See the [Deployment Guide](docs/DEPLOYMENT.md) for backups, upgrades, and custom Nginx setups.

#### Option B: Native via npm (Linux, Windows, or Local Trial)

Requires **Node.js >= 24.14.0** (see `.nvmrc` for the pinned verification version) and npm. Run in a Linux shell or Windows PowerShell:

```sh
npm install -g homeagent-server@latest
mkdir homeagent-server && cd homeagent-server
homeagent-server init
homeagent-server
```

- **Local Access**: Open `http://localhost:3210` and sign in using the `ADMIN_PASSWORD` written to `.env` in the current working directory. SQLite data is stored at `data/server.sqlite`.
- **Public Access**: Set `PUBLIC_URL=https://mcp.example.com` and `TRUST_PROXY_HOPS=1` in `.env`, then reverse-proxy traffic to `127.0.0.1:3210`. Use `systemd` or a process manager for background execution (see [Native Server Deployment](docs/DEPLOYMENT.md#native-server-deployment)).

### 2. Install & Pair a Runner

On the development machine you want to connect, install **Node.js >= 24.14.0**, npm, and `git`:

```sh
npm install -g homeagent-runner@latest
homeagent
```

1. **Interactive Login**: On first launch, the full-screen terminal interface prompts for your Server URL and a device name, creating `~/.homeagent/runner.json`.
2. **Browser Approval**: Press `o` to open the 10-minute approval link in your signed-in browser. Verify the device name, enter an initial project directory (e.g., `/home/me/app` or `E:/Projects/my-app`) and optional project name, and approve.
3. **Automatic Connection**: Once approved, the Runner connects immediately and remembers its configuration path so you can run `homeagent` from any directory.

![HomeAgent Runner TUI with startup card, live connection status, and permission sync logs](docs/screenshots/runner-tui.png)

*Terminal output from an isolated demo environment. Interactive shells open the responsive full-screen Runner TUI; services, piped output, and `homeagent run --plain` emit standard line-based logs.*

- **TUI Shortcuts & Mouse Support**: Press `s` for Settings (device name, concurrency limits, config file, Server switching, autostart, logout), `a` for Activity, `o` to open the Dashboard, `p` to pause/resume, `m` to toggle SGR mouse tracking (or set `HOMEAGENT_MOUSE=0`), and `q` or `Ctrl+C` to exit cleanly.
- **Autostart Service**: Open Settings (`s`) and select **Enable autostart** (or run `homeagent service-install` while stopped) to install a Linux user `systemd` service or a Windows login scheduled task.
- **Server-Owned Policies**: Project directories, command allowlists, environment profiles, and Git write flags are managed centrally on the Server—never hardcoded in local `runner.json`. Command execution and Git writes are disabled by default until enabled in the Dashboard.

### 3. Connect an AI Client

| Endpoint | Public Deployment Example | Notes |
| --- | --- | --- |
| **Web Dashboard** | `https://mcp.example.com` | Admin sign-in, device/client permissions, jobs, and audit logs |
| **MCP Client URL** | `https://mcp.example.com/mcp` | Streamable HTTP endpoint for Claude, ChatGPT, Cursor, etc. |
| **Runner `server` URL** | `https://mcp.example.com` | Base origin without `/mcp` |
| **Health Check** | `https://mcp.example.com/health` | Returns `version` and `runnerProtocol` |

- **OAuth 2.1**: Point your MCP client to `https://mcp.example.com/mcp` and approve the requested device, project, and scope permissions in your browser.
- **Personal Access Token (`Bearer`)**: Issue a scoped token (`read`, `write`, `execute`, `git`) in the Dashboard and configure your client with `Authorization: Bearer <token>`.
- **Version Alignment**: Prefer `homeagent-server` and `homeagent-runner` on the same version (`v2.0.0` in this source branch). Local CLI orchestration requires the matching Runner with the negotiated `local_harness_v2` capability; older Runners cannot execute these runs. Check versions anytime with `homeagent-server --version`, `homeagent --version`, or in the Dashboard header.
- **Client Guides**: See [Connecting AI Clients](docs/CLIENTS.md) for step-by-step instructions across Claude, ChatGPT, Cursor, and the MCP SDK.

## AI Prompting Guide

Connect the upstream assistant to `/mcp`, pair a Runner with a locally signed-in CLI, and bind a project scope in the Dashboard. The assistant delegates a complete task and receives an asynchronous run receipt.

1. Call `list_runners` to find an authorized project and its `scope_key`.
2. Call `delegate_run` with the task, optional `harness`, and a stable `dedupe_key`. New sessions use isolated worktrees by default.
3. Use `inspect_runs` or the Dashboard to read progress, the latest summary, diff statistics and pending approvals. Review the exact operation before `resolve_approval`.
4. Call `steer_or_reply` with the returned `run_id` to continue; set `harness` to hand the same worktree to another engine.

Device project policy and scope grants bound local actions; upstream query tools need `read`, while dispatch and approval tools need `write`. Pi currently runs read-only. See [runtime setup and limits](docs/RUNTIME.md).

### Ready-to-Use Prompt

```text
Use HomeAgent to work on [my-app] on [my-workstation]:
1. Call list_runners and select the exact authorized scope.
2. Call delegate_run with harness=codex and this task: [describe the feature or bug].
   Keep isolated_worktree=true and retain the run_id from the queued receipt.
3. Report the receipt immediately. Check inspect_runs when I ask for progress.
4. Show proposed commands, patches and risks before resolving an approval.
5. Ask the local engine to verify its changes and provide the test result and diff summary.
   Continue this same run with steer_or_reply when I give feedback.
```

For read-only investigation, delegate to a scope with file/command mutations disabled, or choose Pi. A client's read-only grant permits inspecting existing runs; creating a new run still requires upstream `write` permission.

## Remote Assist

Assist credentials receive no public v2 delegation tools. The retained invitation and local-consent facilities serve administrator/internal workflows; they do not grant autonomous runs.

Need a collaborator or teammate's AI agent to help debug a machine without giving them admin credentials or permanent access?

1. **Create an Invitation**: In the Dashboard (**Devices & Projects → Invite a Friend**), generate a 10-minute one-time invitation bound to an existing client authorization.
2. **Run Locally**: The device owner runs the copied command on their machine:
   ```sh
   homeagent assist "https://mcp.example.com/assist#id=...&token=..."
   ```
3. **Explicit Local Consent**: In their local terminal, the device owner selects **1–16 project directories**, per-project read/write/executable allowlists, and a shared time limit (30m / 2h / 8h).
4. **Instant Revocation**: Access starts only after local approval and terminates immediately on local stop, exit, expiration, or disconnect. See the [Remote Assist Guide](docs/REMOTE_ASSIST.md).

## MCP Tools

Public `/mcp` exposes exactly `delegate_run`, `steer_or_reply`, `resolve_approval`, `inspect_runs` and `list_runners`, filtered by current grants.

### Retained Administrator and Runner Internals

The catalog below includes internal tools; file/process/Git tools are not public MCP tools.

| Category | Tools |
| --- | --- |
| **Discovery & Handoff** | `list_devices`, `get_project_context`, `save_project_note` |
| **Files & Code Editing** | `list_directory`, `read_file`, `read_files`, `write_file`, `create_directory`, `move_file`, `get_file_info`, `search_files`, `edit_block`, `edit_files`, `apply_unified_diff`, `get_edit_transactions`, `recover_edit_transaction` |
| **LSP & Code Intelligence** | `lsp_document_symbols`, `lsp_workspace_symbols`, `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_diagnostics` |
| **Processes & Persistent Shells** | `start_process`, `run_command`, `wait_process`, `read_process_output`, `tail_process_output`, `write_process_input`, `list_processes`, `stop_process`, `start_shell`, `run_shell`, `list_shells`, `stop_shell` |
| **Delegation** | `delegate_run`, `steer_or_reply`, `resolve_approval`, `inspect_runs`, `list_runners` |
| **Local orchestration bridge** | `ha_set_followup`, `ha_delegate_peer`, `ha_send_outbox`, `ha_permission_gate` |
| **Git Workflow** | `git_status`, `git_diff`, `git_log`, `git_add`, `git_commit`, `git_commit_paths`, `git_branches`, `git_switch_branch`, `git_fetch`, `git_pull`, `git_push` |

Public delegation is filtered by workspace, scope and tool grants. The Server queues work and the outbound Runner executes locally without client polling. Detailed file/process tools remain administrator internals. See [v2 runtime configuration](docs/RUNTIME.md).

Every machine tool targets an explicit `projectId` (and requires `deviceId` whenever multiple authorized devices are online). Processes are tracked by job UUIDs owned by the initiating client principal and project—never arbitrary OS PIDs—and supervised via Linux process groups or Windows Job Objects. See [Development Workflow](docs/DEVELOPMENT_WORKFLOW.md) and [Tool Reference](docs/TOOLS.md).

### Two-Layer Web Permissions

Effective access is always the intersection of **Device Capability Limits ∩ Client Authorization**:

- **Device Policy**: Per-project root paths (or explicit device-wide file access), command allowlists (or explicit unrestricted program execution), local Git writes, `fetch`/`pull` network access, and separate `push` authorization.
- **Client Grants**: Live adjustment of authorized devices, projects, scopes (`read` / `write` / `execute` / `git`), individual tools, and advanced toggles for existing OAuth or PAT credentials—without rotating tokens.
- **Temporary Elevation**: Grant minute-level temporary permissions on either layer; expiration automatically cancels in-flight calls, stops managed jobs, and restores the baseline policy.

## Project Structure & Documentation

```text
bin/            # CLI entry points for homeagent-server and homeagent
src/
  shared/       # Versioned wire schemas, tool contracts, and permission scopes
  runtime/      # Durable events, sessions, timers, approvals, memory, and outbox
  server/       # MCP HTTP transport, WebSocket hub, OAuth, pairing, SQLite, runtime API
  runner/       # Outbound Runner, local CLI harnesses, permission gates, file/process/Git executors, TUI
public/         # Self-contained Web Dashboard assets (zero CDN or external font dependencies)
deploy/         # Caddy and Nginx reverse-proxy templates
scripts/        # Secret initialization, SQLite online backup, and release verification
tests/          # Security, tool, TUI, and end-to-end MCP/WebSocket/OAuth test suites
runtime/        # Windows Job Object process-tree supervisor sources
licenses/       # Locked runtime dependency license notices
```

*Note: Detailed operational guides in `docs/` are available in both English (canonical, unsuffixed files) and Simplified Chinese (`.zh-CN.md` files), using identical CLI commands and configuration keys across platforms.*

| Guide | Description |
| --- | --- |
| [Documentation Index](docs/README.md) | Complete documentation overview |
| [Always-On Runtime](docs/RUNTIME.md) | Local CLI setup, asynchronous delegation, scopes, timers, approvals, memory, notifications, and recovery |
| [Deployment & Operations](docs/DEPLOYMENT.md) | Docker Compose, Caddy, Nginx, Cloudflare Tunnel, pairing, autostart, and backups |
| [Connecting AI Clients](docs/CLIENTS.md) | Claude, ChatGPT, Cursor, and MCP SDK setup |
| [Development Workflow](docs/DEVELOPMENT_WORKFLOW.md) | Command profiles, batch file edits, recovery journals, and workflow boundaries |
| [Remote Assist Guide](docs/REMOTE_ASSIST.md) | One-time invitations, multi-project local consent, and security considerations |
| [Tools & Admin Reference](docs/TOOLS.md) | Tool schemas, scopes, pagination limits, and admin endpoints |
| [Architecture](docs/ARCHITECTURE.md) | Module boundaries, wire protocol, persistence, and concurrency model |
| [Security Policy](SECURITY.md) | Trust boundaries, execution model, and vulnerability reporting |
| [Validation Record](docs/VALIDATION.md) | Automated verification coverage and environment scope |
| [Project Comparison](docs/COMPARISON.md) & [Source Audit](docs/WEBCODEX_CODE_AUDIT.md) | Architectural comparison and tool-by-tool audit against reference systems |

## Development & Verification

To build and run from source. The event runtime is disabled by default; set `HOMEAGENT_RUNTIME_ENABLED=true` and bind a project scope as described in the [runtime guide](docs/RUNTIME.md) before delegating work:

```sh
git clone https://github.com/jhxxr/HomeAgent.git
cd HomeAgent
npm ci
npm run build
npm run init
npm run server
```

Run the full verification suite before submitting changes:

```sh
npm run verify
npm run notices:check
npm audit --omit=dev --audit-level=high
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and [docs/OPEN_SOURCE.md](docs/OPEN_SOURCE.md) for source archive and dual-package npm release checks.

## Security & License

- **Execution Boundary**: Directory policies strictly confine built-in file tools, and Runner state/credentials are always excluded. However, **command allowlists are not an OS sandbox**—once you authorize an interpreter, shell, or build tool, it runs with the OS privileges of the Runner user account. Use a dedicated low-privilege user account, container, or VM when isolating untrusted workloads. See [SECURITY.md](SECURITY.md).
- **License**: Released under the [MIT License](LICENSE). Third-party runtime dependencies retain their respective licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). HomeAgent is an independent open-source project and is not affiliated with WebCodex, Desktop Commander, or any AI client vendor.
