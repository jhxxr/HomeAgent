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

**HomeAgent** is a self-hosted [Model Context Protocol (MCP)](https://modelcontextprotocol.io) relay and local execution system. It lets you send development tasks to trusted Linux and Windows machines from a browser or an MCP client, without exposing inbound ports on those machines.

An outbound **Runner** connects to your **HomeAgent Server** and launches locally installed, signed-in Claude Code, Codex, or Pi. The Server queues work and keeps session pointers, approvals, timers, shared memory, and delivery records. In local CLI mode, the Server needs no model API key; the CLI's own model provider still receives the prompts and tool results it is sent.

> **In v2.3.3:** The Dashboard opens on **Device Overview**. **Agent** and **Workspaces** are direct tabs in the same console. Use Workspaces to hand off a complete plan, inspect artifacts, select a location to request a change, and handle one decision at a time. Independent modules run in isolated worktrees; a combined result must pass its saved acceptance conditions before completion. See the [release notes](CHANGELOG.md) and [cloud-client workflow](docs/CLIENTS.md).

## Key Features

| Your Infrastructure, Your Control | Built for Real-World Development |
| --- | --- |
| **Self-Hosted Control Plane**: Run the Server, embedded SQLite database, and audit trail on your own VPS, homelab, or local network. | **Agent Conversations**: Start or resume a conversation, choose a supported model and thinking level, and review replies, tool output, and approvals in one thread. |
| **Outbound-Only Runners**: Connect trusted development machines over authenticated `WSS` on public deployments without port forwarding on them. | **Local CLI Orchestration**: Run Claude Code, Codex, or Pi under the Runner's account; start in an isolated Git worktree and resume or hand off the same workspace. |
| **Two-Layer Permissions**: Limit device projects and capabilities, then grant each MCP client only the devices, projects, and tools it needs. | **Exact-Action Approvals**: Review the particular command, arguments, worktree, or diff before approving. The approval applies to that action, not every future command. |
| **Observable Work**: See Runner status, execution records, bounded command output, and audit events in the Dashboard. | **Event-Driven Follow-Ups**: Use timers, shared memory, and delivery receipts for recurring work without keeping a model running to poll for tasks. |

## Architecture

```mermaid
flowchart TB
    Browser["Operator · Web Dashboard"] -->|"HTTPS"| Server["HomeAgent Server"]
    Clients["Claude / ChatGPT / Cursor"] -->|"HTTPS · Streamable MCP · OAuth / Bearer"| Server
    Server --- State["SQLite · Events · Timers · Approvals · Audit"]
    Runner["Linux / Windows Runner"] -->|"Outbound WSS · dispatch over the same connection"| Server
    Runner --> CLI["Locally signed-in Claude Code / Codex / Pi"]
    CLI --- Worktree["Bound project or session worktree"]
```

- **Protocol Compatibility**: `/mcp` uses Streamable HTTP on the official MCP SDK, with support for `2026-07-28` discovery/envelopes and `2025` legacy clients. Check your client's transport and authentication support in the [connection guide](docs/CLIENTS.md).
- **Authentication**: Sign into the Dashboard with an administrator password or [XAuth](https://github.com/jhxxr/XAuth) OIDC. MCP clients use OAuth 2.1 authorization code with `S256` PKCE or scoped bearer tokens; Runners enroll with a one-time approval or pairing code.
- **Version Boundary**: HomeAgent is a single-operator system with multiple Runners and projects. The v2 inbox and Agent sessions replace the 0.x task-claim, lease, and Kanban workflow. When upgrading, back up the Server and keep Server and Runner versions aligned.

## Interface Preview

**Device Overview** is the home page. The main navigation opens **Agent** conversations (`/#runtime`), **Workspaces** for persistent goals, artifacts and decisions (`/#workspaces`), and management panels without leaving the console.

![HomeAgent widescreen Dashboard: client-to-MCP-to-Runner topology, jobs, permissions, and audit activity](docs/screenshots/dashboard.png)

*These screenshots show earlier isolated management demos. The v2.3 workspace uses an artifact-first layout with progressive actions and on-demand details.*

<details>
<summary><strong>View mobile topology layout</strong></summary>

<img src="docs/screenshots/dashboard-mobile.png" width="360" alt="HomeAgent mobile Dashboard: compact client-to-MCP-to-Runner topology">

</details>

<details>
<summary><strong>View device permissions &amp; job output</strong></summary>

**Device Permissions** · Set project directories, command permissions, Git access, and temporary grants from the browser.

![Device permission settings: project paths, development access, and Git permissions](docs/screenshots/permissions.png)

**Execution &amp; Output** · Inspect execution records and read bounded command output.

![Job management: execution records and test output](docs/screenshots/jobs.png)

</details>

## Quick Start

HomeAgent is published as two separate npm packages:

| Component | npm Package | Command | Where to Install |
| --- | --- | --- | --- |
| **Server & Web Dashboard** | [`homeagent-server`](https://www.npmjs.com/package/homeagent-server) | `homeagent-server` | Your VPS, homelab server, or local machine |
| **Outbound Runner** | [`homeagent-runner`](https://www.npmjs.com/package/homeagent-runner) | `homeagent` | Each Linux or Windows development machine |

| Deployment Scenario | Recommended Approach |
| --- | --- |
| Public Linux server (24/7) | Docker Compose, your own domain, and Caddy HTTPS |
| Local trial or existing Node.js host | Global npm install of `homeagent-server` |
| Existing Nginx or Caddy proxy | Bind the Server to `127.0.0.1:3210` behind your proxy |

The basic sequence is **deploy the Server → pair a Runner → start a workspace or connect an MCP client**.

### 1. Deploy the Server

#### Option A: Docker Compose with Caddy (Linux Server)

Requires Docker Engine, Docker Compose v2, and Git. Point your domain at the server and allow inbound TCP `80` and `443`. The example pins a released tag; see [GitHub Releases](https://github.com/jhxxr/HomeAgent/releases) for newer versions.

```sh
git clone --branch v2.3.3 --depth 1 https://github.com/jhxxr/HomeAgent.git
cd HomeAgent

# Generate the administrator password and session secret without installing Node.js on the host.
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work \
  node:24.22.1-bookworm-slim node scripts/init.mjs
```

Edit `.env`, keep the generated `ADMIN_PASSWORD` and `SESSION_SECRET`, and substitute your own domain:

```dotenv
PUBLIC_URL=https://mcp.example.com
DOMAIN=mcp.example.com
TRUST_PROXY_HOPS=1
```

```sh
docker compose --profile proxy up -d --build
docker compose --profile proxy ps
curl --fail https://mcp.example.com/health
```

Caddy handles HTTPS and WebSocket proxying. Sign in at the public origin with the generated administrator password. The default Server port `3210` is published on loopback; SQLite persists in the `server-data` Docker volume. For Nginx, backup, recovery, and upgrades, see the [Deployment Guide](docs/DEPLOYMENT.md).

#### Option B: Native via npm (Linux, Windows, or Local Trial)

Requires **Node.js ≥ 24.14.0** and npm. Run the following in the directory where you want to keep the Server's state:

```sh
npm install -g homeagent-server@latest
mkdir homeagent-server
cd homeagent-server
homeagent-server init
homeagent-server
```

- **Local Access**: Open `http://localhost:3210`. The administrator password is `ADMIN_PASSWORD` in the generated `.env`; SQLite defaults to `data/server.sqlite`.
- **Public Access**: Set a stable HTTPS `PUBLIC_URL` and proxy to the loopback Server. Set `TRUST_PROXY_HOPS` for your actual proxy chain and preserve WebSocket upgrades. Use a fixed working directory if running the Server as a service. See [Deployment & Recovery](docs/DEPLOYMENT.md).

### 2. Install & Pair a Runner

On the development machine, install **Node.js ≥ 24.14.0** and npm. Install Git for Git work and isolated worktrees.

```sh
npm install -g homeagent-runner@latest
homeagent
```

1. **Interactive Login**: In the Runner, enter the Server base URL and a device name. Use `https://mcp.example.com`, not the `/mcp` endpoint.
2. **Browser Approval**: Open the one-time approval link in a signed-in browser. Check the device name and approve only the project directory you intend to share.
3. **Connect**: After approval, the Runner connects outbound and remembers the configuration location. You can manage project paths and grants later under **Devices & Projects**.

![HomeAgent Runner TUI: startup, connection status, and permission synchronization](docs/screenshots/runner-tui.png)

Use `?` for TUI help and the Settings screen for connection diagnostics and autostart. `homeagent run --plain` produces line-based logs for scripts and services. Keep the Runner connection file outside shared projects.

### 3. Connect an AI Client (Optional for the Web Agent)

| Endpoint | Public Example | Purpose |
| --- | --- | --- |
| **Web Dashboard** | `https://mcp.example.com` | Operator login, Device Overview, Agent conversations, and policies |
| **MCP Client URL** | `https://mcp.example.com/mcp` | Streamable HTTP delegation endpoint |
| **Runner Server URL** | `https://mcp.example.com` | Base origin for enrollment and the outbound connection |
| **Health Check** | `https://mcp.example.com/health` | Service health, `version`, and `runnerProtocol` |

Add the MCP URL to your client and use OAuth for browser consent, or issue a scoped PAT and configure `Authorization: Bearer <token>` in a client that supports bearer authentication. Grant only the target device, project, and tools. See [Connecting AI Clients](docs/CLIENTS.md). Check that both sides are on a matching version with `homeagent-server --version` and `homeagent --version`.

### 4. Start a Persistent Workspace

1. Set `HOMEAGENT_RUNTIME_ENABLED=true` and restart the Server. Install and sign into a supported local CLI on the Runner, then bind its device and project through **Manage → Agent → Bind Device & Project**.
2. In **My Work**, choose **Start work**, select the project, and enter a goal or paste the agreed plan. Review the plan and completion conditions before starting. Optional automation grants apply only to this work and remain subject to project permissions.
3. Open the delivered artifact, select a position to request a revision, or answer the current decision. Plan, evidence and history stay available in the detail drawer. Cloud clients can use `handoff_work` and retain the same work ID; see [Connecting AI Clients](docs/CLIENTS.md).

### Existing Agent Conversations

1. Set `HOMEAGENT_RUNTIME_ENABLED=true` in the Server environment and restart or recreate the service so it reads the new setting. The default execution mode, `local_cli`, does not require a Server model API key.
2. Install and sign into Claude Code, Codex, or Pi under the account that runs the Runner. Pair the Runner and configure a device project.
3. In **Agent**, choose **Bind Device & Project** (绑定设备与项目), save the scope, and send a task. New conversations default to an isolated worktree; continuing a session keeps its existing working directory.
4. Select an engine and the model or thinking options it reports. Read-only is suitable for inspection; approval mode allows scope-authorized work and asks for approval when needed. Handle pending approvals in the conversation or operations panel.

**Native full access is off by default.** It requires an explicit local Runner opt-in, the matching device and scope policy, and operator confirmation for each turn. Native CLI tools use the OS account's privileges without HomeAgent per-tool approval. This mode is not a workspace toggle and does not carry over to ordinary follow-ups. See [Runtime Operations](docs/RUNTIME.md) before using it.

## AI Prompting Guide

Tell the assistant the exact machine, project scope, expected output, and permitted side effects. For MCP, discover the allowed scope with `list_runners`, queue work with `delegate_run`, and keep the `run_id` from its receipt. A queued receipt is not a completed task. Use `inspect_runs` before retrying an uncertain request and reuse its stable `dedupe_key` when resubmitting it.

### Ready-to-Use Prompt Templates

#### 1. Feature Development or Bug Fix

```text
Use HomeAgent for [project] on [my-workstation]. Find its exact authorized scope
with list_runners, then queue [task] with delegate_run in an isolated worktree.
Return the run ID. Ask the local engine to verify the change and summarize the
files touched, tests run, and remaining risks. Don't commit or push without my approval.
```

#### 2. Read-Only Code Review & Troubleshooting

```text
Inspect [symptom] in [project]. Choose a scope configured for reading without write
or execution grants. Find the likely cause, point to the relevant files, and
recommend a fix. Do not modify files, run programs, or use Git network operations.
```

A read-only MCP grant can inspect existing runs; dispatching a new analysis still needs the dispatch tool's `write` grant. In the Web Agent, select **Read-only** for a read-only turn.

#### 3. Resume Work from a Previous Session

```text
Inspect HomeAgent run [run_id] and its pending approvals before starting anything.
Continue the same session with steer_or_reply: [new requirements or feedback].
Keep the existing worktree, show what changed since the last result, and ask before
switching engines or creating a new session.
```

#### 4. Run Tests & Summarize the Result

```text
Ask the local agent in [project] to run the agreed test command in its worktree.
If approval is needed, show the exact command, working directory, and risk first.
Report the test failures and a short diff summary; leave unrelated changes alone.
If the outcome is uncertain, inspect the run before retrying.
```

## Remote Assist

For a temporary support session in an environment with the supported internal integration, use the **Invite a Friend** (邀请朋友) flow instead of sharing an administrator account or permanently pairing another person's machine.

1. **Create an Invitation**: In **Devices & Projects**, choose the existing client authorization and the maximum access and duration you want to request. Generate a short-lived one-time invitation.
2. **Start on the Local Machine**: The device owner reviews and runs the generated `homeagent assist` command in their own terminal. Send the invitation privately; it contains a credential.
3. **Review & Consent**: The device owner picks the project directories, verifies requested permissions, and approves the duration locally.
4. **End the Session**: Local stop, disconnection, or expiration ends the temporary access. See the [Remote Assist Guide](docs/REMOTE_ASSIST.md).

Assist credentials do not get public MCP delegation tools or native full access. The invitation does not bypass local consent.

## MCP Tools

Public `/mcp` provides work handoff and single-run delegation tools, filtered by current device/project, work and client grants:

| Work Tool | Purpose | Required Client Scope |
| --- | --- | --- |
| `handoff_work` | Save a complete plan and queue its modules under one work ID. | `write` |
| `inspect_work` | Retrieve requirements, artifacts, evidence and unresolved decisions. | `read` |
| `revise_work` | Continue the same work with a version-checked change request. | `write` |
| `resolve_work_decision` | Answer a saved product decision without approving tools. | `write` |
| `resume_work` | Resume stalled modules with new evidence or a repair approach. | `write` |

| Tool | Purpose | Required Client Scope |
| --- | --- | --- |
| `list_runners` | Discover visible Runners and project scopes. | `read` |
| `delegate_run` | Queue a task for an authorized scope and return its identifiers. | `write` |
| `inspect_runs` | Read run status, bounded summaries, and relevant approvals. | `read` |
| `steer_or_reply` | Queue a follow-up for an existing run; optionally hand it to another engine. | `write` |
| `resolve_approval` | Approve or reject the specific saved action. | `write` |

Low-level file, process, and Git tools are administrator/Runner internals, not public v2 MCP tools. See [Tool Reference](docs/TOOLS.md) and the [generated contracts](docs/contracts.json) for current schemas and limits.

### Two-Layer Web Permissions

- **Device Policy**: Define project roots, file access, permitted programs, and Git grants for each Runner. Use project-scoped access by default.
- **Client Grants**: Restrict each OAuth or PAT credential to the devices, projects, scopes, and tools it needs. A client cannot exceed the device's policy.
- **Runtime Scope & Approval**: A CLI run also needs the operation allowed by its bound scope. An approval is limited to the exact saved action; it does not silently expand device or client policy.

## Project Structure & Documentation

```text
bin/            # Server and Runner command entry points
src/
  shared/       # Versioned wire schemas, tool contracts, and scopes
  runtime/      # Durable events, sessions, timers, approvals, memory, and outbox
  server/       # MCP, WebSocket hub, Dashboard, OAuth, pairing, and SQLite
  runner/       # Outbound Runner, local CLI adapters, permission gates, and TUI
public/         # Web Dashboard assets
runtime/        # Windows Job Object process-tree supervisor sources
scripts/        # Initialization, backup, verification, and packaging
deploy/         # Caddy and Nginx examples
tests/          # Protocol, policy, runtime, and cross-platform fixtures
licenses/       # Locked runtime dependency license notices
```

| Guide | What It Covers |
| --- | --- |
| [Documentation Index](docs/README.md) | Guides and references in English and Simplified Chinese |
| [Runtime Operations](docs/RUNTIME.md) | Local CLI setup, worktrees, access modes, approvals, timers, and memory |
| [Deployment & Recovery](docs/DEPLOYMENT.md) | Docker, native installation, reverse proxies, upgrades, and backups |
| [Connecting AI Clients](docs/CLIENTS.md) | MCP transport, OAuth, scoped credentials, and delegation |
| [Development Workflow](docs/DEVELOPMENT_WORKFLOW.md) | Internal tools and development boundaries |
| [Remote Assist](docs/REMOTE_ASSIST.md) | Temporary invitations and local consent |
| [Architecture](docs/ARCHITECTURE.md) and [Tool Reference](docs/TOOLS.md) | Component boundaries, contracts, and tool limits |
| [Validation Record](docs/VALIDATION.md) | What has actually been verified and where |
| [Security Policy](SECURITY.md) | Execution boundaries and private vulnerability reporting |
| [Project Comparison](docs/COMPARISON.md) and [Source Audit](docs/WEBCODEX_CODE_AUDIT.md) | Reference designs and historical tool comparisons |

## Development & Verification

To build and run from a checkout:

```sh
git clone https://github.com/jhxxr/HomeAgent.git
cd HomeAgent
npm ci
npm run build
npm run init
npm run server
```

```sh
npm run verify
npm run notices:check
npm audit --omit=dev --audit-level=high
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and [Release Preparation](docs/OPEN_SOURCE.md) for source archives and npm packages. Fixture tests do not substitute for validating a real CLI, model provider, or MCP client in your environment.

## Security & License

HomeAgent is intended for an operator who controls and trusts the Server and Runner accounts. **Project grants and command allowlists are not an OS sandbox.** A permitted shell, build tool, or full-access CLI can use the OS privileges of the Runner's account. Use a dedicated low-privilege account, container, or VM where OS isolation matters. Protect Runner credentials, model credentials, backups, and SQLite data, and review exact arguments before approving a mutation. See [Security Policy](SECURITY.md).

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release history](CHANGELOG.md)
