<p align="center">
  <img src="public/icon.png" width="128" height="128" alt="HomeAgent 图标">
</p>

<h1 align="center">HomeAgent</h1>

<p align="center">
  <strong>让 AI 连接你的开发机器。</strong><br>
  事件驱动休眠运行时 · 本地主动执行 · 原位冻结审批
</p>

<p align="center">
  <a href="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml"><img src="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/homeagent-server"><img src="https://img.shields.io/npm/v/homeagent-server?label=server&amp;color=0755ff" alt="Server npm version"></a>
  <a href="https://www.npmjs.com/package/homeagent-runner"><img src="https://img.shields.io/npm/v/homeagent-runner?label=runner&amp;color=0755ff" alt="Runner npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-147a57" alt="MIT License"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.14-339933" alt="Node.js 24.14 or newer"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#ai-远程开发教程与提示词模板">提示词教程</a> ·
  <a href="#远程协助">远程协助</a> ·
  <a href="#mcp-工具">MCP 工具</a> ·
  <a href="docs/DEPLOYMENT.zh-CN.md">部署指南</a> ·
  <a href="docs/CLIENTS.zh-CN.md">AI 客户端</a> ·
  <a href="docs/README.zh-CN.md">完整文档</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

---

**HomeAgent v2** 将持久事件控制面与本地 Claude Code、Codex、Pi CLI 编排结合：Server 管理会话指针、定时器、项目记忆、审批和通知；[MCP](https://modelcontextprotocol.io) 提供五个异步委托工具。

被控端的 **Runner** 通过认证的 WebSocket（`WSS`）主动连出，在本地使用已登录的官方 CLI 执行获准操作，无需在开发机开放入站端口。本地模式不需要 Server 模型 Key，完整会话留在各 CLI，控制面保存指针和摘要。

> **v2**：后台控制权已收归 Server，移除了工单认领、续租和拖拽看板。[启动并配置 v2](docs/RUNTIME.zh-CN.md)。v2.0.0 已以源码归档和 `homeagent-server`／`homeagent-runner` npm 包发布。

## 核心特性

| 自己的机器，自己的控制权 | 面向真实开发工作流 |
| --- | --- |
| **自托管控制面**：Server、内嵌 SQLite 与审计日志全部部署在自己的云服务器或局域网中。 | **本地 CLI 编排**：隔离工作树、原生会话续聊、跨引擎接力、定时复查和精确动作审批。 |
| **Runner 主动外连**：Linux / Windows 开发机通过加密 `WSS` 主动连接，无需端口映射或暴露公网入站端口。 | **可观测的进程任务**：短命令同步返回；长任务支持等待、环形尾部日志、标准输入与进程树级停止。 |
| **双层权限模型**：设备能力上限与客户端 OAuth / 令牌范围取交集，支持分钟级临时提权与到期自动回收。 | **安全的 Git 流程**：查看状态与差异、仅提交指定路径而不污染其他暂存区修改，并独立控制 `fetch` / `pull` / `push`。 |

## 工作原理

```mermaid
flowchart TB
    Clients["Claude / ChatGPT / Cursor"] -->|"HTTPS · MCP · OAuth / Bearer"| Server["HomeAgent Server"]
    Server --- Console["控制台 · SQLite · 审计日志"]
    Server --- Runtime["事件 · 定时器 · 审批 · 记忆 · Outbox"]
    Server -->|"通过已建立的 WSS 派发运行"| Runner["Linux / Windows Runner"]
    Runner --> Harness["本地登录的 Claude Code / Codex / Pi"]
    Harness --- Worktree["项目工作树"]
```

- **协议兼容**：基于 MCP 官方 SDK v2 实现 Streamable HTTP（`/mcp`），同时支持 `2026-07-28` 发现与信封规范及 `2025` 协议兼容。
- **认证体系**：控制台支持管理员密码与 [XAuth](https://github.com/jhxxr/XAuth) OIDC 登录（首个登录的 XAuth 账号自动绑定为唯一管理员）；客户端支持带 `S256` PKCE 的 OAuth 2.1 授权码流程、按范围受限的 Bearer 令牌（PAT），以及浏览器/配对码一次性设备绑定。
- **发布范围**：**v2.0.0** 支持单管理员、精确工作区绑定、本地 CLI、自动隔离工作树、会话续接、持久审批恢复、多设备与多项目。CLI 使用 JSON/RPC 管道，详见[配置与验证范围](docs/RUNTIME.zh-CN.md)。

## 界面预览

默认控制台展示待批准操作、事件／会话时间线和记忆／定时器；原设备权限、执行记录与拓扑仍保留。下图为此前的拓扑视图。

![HomeAgent 大屏控制台：客户端、MCP Server 与 Runner 拓扑，以及任务、权限与审计概览](docs/screenshots/dashboard.png)

*截图由真实浏览器在本地隔离演示环境中生成，使用演示设备与项目，不包含生产数据。*

<details>
<summary><strong>查看手机端紧凑拓扑布局</strong></summary>

手机端同屏保留「客户端 → MCP Server → Runner」动态拓扑、活动圆环与调用连线；点击任意节点即可打开完整配置，其余视图通过顶部分段导航切换。

<img src="docs/screenshots/dashboard-mobile.png" width="360" alt="HomeAgent 手机控制台：客户端、中央 MCP 与 Runner 同屏连接的动态拓扑">

</details>

<details>
<summary><strong>查看设备权限设置与任务输出</strong></summary>

**设备权限** · 在浏览器中配置项目目录、访问预设、命令允许列表、Git 读写开关及授权时长。

![设备权限设置：项目目录、完整开发与 Git 权限](docs/screenshots/permissions.png)

**任务与输出** · 按状态筛选任务、查看执行元数据并读取受限命令输出。

![任务管理：执行记录与测试输出](docs/screenshots/jobs.png)

</details>

## 快速开始

Server 与 Runner 拆分为两个独立的 npm 包，分别安装在中继服务器与需要被操作的开发机器上：

| 组件 | npm 包 | CLI 命令 | 安装位置 |
| --- | --- | --- | --- |
| **Server 与 Web 控制台** | `homeagent-server` | `homeagent-server` | 云服务器、家庭服务器或本机 |
| **Runner（被控端）** | `homeagent-runner` | `homeagent` | 需要接入的 Linux / Windows 开发机 |

| 部署场景 | 推荐方式 |
| --- | --- |
| Linux 公网服务器长期运行 | Docker Compose + 自有域名 + Caddy 自动 HTTPS |
| 本机试用或已有 Node.js 环境 | npm 全局安装并运行 `homeagent-server` |
| 已有 Nginx / Caddy 反向代理 | Server 监听 `127.0.0.1:3210`，由现有反代提供 HTTPS |

推荐按以下顺序操作：**1. 部署 Server → 2. 安装并配对 Runner → 3. 连接 AI 客户端**。

### 1. 部署 Server

#### 方式 A：Docker Compose + Caddy（适合 Linux 公网服务器）

准备 Docker Engine、Docker Compose v2 和 Git，将域名解析到服务器并放行 TCP `80` / `443` 端口。将下方示例中的 `mcp.example.com` 替换为你的域名：

```sh
git clone --branch v2.0.0 --depth 1 https://github.com/jhxxr/HomeAgent.git
cd HomeAgent

# 使用容器生成随机密码和会话密钥，无需在宿主机安装 Node.js
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work \
  node:24.22.1-bookworm-slim node scripts/init.mjs
```

编辑生成的 `.env`，保留随机生成的 `ADMIN_PASSWORD` 与 `SESSION_SECRET`，设置你的公网域名：

```dotenv
PUBLIC_URL=https://mcp.example.com
DOMAIN=mcp.example.com
TRUST_PROXY_HOPS=1
```

构建并启动服务：

```sh
docker compose --profile proxy up -d --build
docker compose --profile proxy ps
curl --fail https://mcp.example.com/health
```

Caddy 会自动申请 TLS 证书并代理 HTTP 与 WebSocket。浏览器打开 `https://mcp.example.com`，使用 `.env` 中的 `ADMIN_PASSWORD` 登录控制台。`3210` 端口仅绑定宿主机 `127.0.0.1`，SQLite 数据保存在 `server-data` 命名卷中。备份、升级与现有 Nginx 反代配置详见 [部署指南](docs/DEPLOYMENT.zh-CN.md)。

#### 方式 B：npm 原生运行（适合 Linux / Windows 本机试用或已有 Node.js 环境）

需要 **Node.js >= 24.14.0**（仓库验证版本见 `.nvmrc`）与 npm。在 Linux Shell 或 Windows PowerShell 中执行：

```sh
npm install -g homeagent-server@latest
mkdir homeagent-server && cd homeagent-server
homeagent-server init
homeagent-server
```

- **本机访问**：打开 `http://localhost:3210`，管理员密码位于当前目录 `.env` 的 `ADMIN_PASSWORD` 中，SQLite 默认保存在 `data/server.sqlite`。
- **公网访问**：将 `.env` 中的 `PUBLIC_URL` 改为固定 HTTPS 域名并设置 `TRUST_PROXY_HOPS=1`，再通过 Nginx / Caddy 反代至 `127.0.0.1:3210`。长期后台运行可配置 `systemd`（见 [原生部署 Server](docs/DEPLOYMENT.zh-CN.md#原生部署-server)）。

### 2. 安装并配对 Runner

在需要被 AI 操作的开发机器上安装 **Node.js >= 24.14.0**、npm（以及供 Git 工具使用的本机 `git`）：

```sh
npm install -g homeagent-runner@latest
homeagent
```

1. **交互式登录**：首次启动进入全屏欢迎页，按 `Enter` 填写 Server 地址与设备名称，自动生成 `~/.homeagent/runner.json`。
2. **浏览器批准**：等待批准界面按 `o` 打开 10 分钟有效的浏览器验证链接，核对设备名称并填写初始项目目录（如 `/home/me/app` 或 `E:/Projects/my-app`）与可选项目名称后批准。
3. **自动连接**：批准后 Runner 立即建立连接，并记住配置文件位置；此后在任意目录下运行 `homeagent` 即可直接重连。

![HomeAgent Runner TUI：启动卡片、实时连接状态和权限同步日志](docs/screenshots/runner-tui.png)

*隔离演示环境中的终端输出。交互式终端启动响应式全屏 TUI；后台服务、管道输出或 `homeagent run --plain` 则输出标准纯文本日志。*

- **快捷键与鼠标交互**：按 `s` 打开设置（设备名称、并发上限、输出与历史记录限制、切换配置或服务地址、开机自启、退出登录），按 `a` 查看活动记录，`o` 打开控制台网页，`p` 暂停/恢复连接，`m` 切换 SGR 鼠标模式（或设置 `HOMEAGENT_MOUSE=0`），`q` 或 `Ctrl+C` 退出并恢复原终端画面。
- **开机自启**：在设置（`s`）中选择「启用自启动」（或停止前台进程后运行 `homeagent service-install`），Linux 会安装用户级 `systemd` 服务，Windows 会注册当前用户登录计划任务。
- **服务端托管权限**：项目路径、命令允许列表、环境 Profile 与 Git 写入开关统一保存在 Server 端，本地 `runner.json` 仅保存连接信息与设备凭据。命令执行与 Git 写入默认关闭，需在控制台按需开启。

### 3. 连接 AI 客户端

| 用途 | 公网部署示例 | 说明 |
| --- | --- | --- |
| **Web 控制台** | `https://mcp.example.com` | 管理员登录、设备与客户端权限、任务及审计日志 |
| **AI 客户端 MCP 地址** | `https://mcp.example.com/mcp` | 供 Claude、ChatGPT、Cursor 等连接的 Streamable HTTP 入口 |
| **Runner `server` 地址** | `https://mcp.example.com` | 填写根域名，不要加 `/mcp` |
| **健康检查** | `https://mcp.example.com/health` | 返回 `version` 与 `runnerProtocol` |

- **OAuth 2.1 连接**：在 MCP 客户端填入 `https://mcp.example.com/mcp`，在弹出的浏览器页面中勾选允许访问的设备、项目与权限范围。
- **Bearer 令牌（PAT）连接**：在控制台为已配对设备签发指定 `read / write / execute / git` 范围的客户端令牌，并以 `Authorization: Bearer <token>` 方式接入。
- **版本一致性**：建议 `homeagent-server` 与 `homeagent-runner` 使用同一版本（`v2.0.0`）；本地 CLI 编排要求匹配版本且协商 `local_harness_v2` 能力的 Runner；旧 Runner 无法执行此类运行。可通过 `homeagent-server --version`、`homeagent --version` 或控制台顶部查看。
- **客户端配置详情**：各客户端完整接入步骤见 [AI 客户端连接指南](docs/CLIENTS.zh-CN.md)。

## AI 远程开发教程与提示词模板

将上游助理连接到 `/mcp`，配对已登录本地 CLI 的 Runner，并在面板绑定项目 Scope。助理委托完整任务，立即取得异步运行回执。

1. 调用 `list_runners`，选取已授权项目及其 `scope_key`。
2. 调用 `delegate_run`，提供任务、可选 `harness` 和稳定的 `dedupe_key`；新会话默认使用隔离工作树。
3. 通过 `inspect_runs` 或面板查看进度、摘要、Diff 统计和待批项；核对具体操作后再调用 `resolve_approval`。
4. 后续使用回执中的 `run_id` 调用 `steer_or_reply`；指定另一 `harness` 可在同一工作树接力。

本地操作同时受设备项目策略和 Scope 限制。上游查询需要 `read`，派单与审批需要 `write`。Pi 当前只读，完整配置与限制见[运行时指南](docs/RUNTIME.zh-CN.md)。

### 可直接复制的提示词

```text
请通过 HomeAgent 处理设备 [我的开发机] 上的项目 [my-app]：
1. 调用 list_runners，选择准确的已授权 Scope。
2. 调用 delegate_run，选择 harness=codex，任务为：[具体功能或 Bug]。
   保持 isolated_worktree=true，保存队列回执中的 run_id。
3. 立即告诉我派单回执；我询问进度时再用 inspect_runs 查看。
4. 遇到审批先展示具体命令、补丁与风险，再处理 resolve_approval。
5. 要求本地引擎验证改动并提供测试结果和 Diff 摘要；
   我补充需求时用 steer_or_reply 继续同一运行。
```

只读调查可委托给禁止修改与执行的 Scope，或选择 Pi。客户端只有 `read` 时可查看已有运行；新建调查任务仍需上游 `write` 派单权限。

## 远程协助

Assist 凭据不获得公共 v2 委托工具。保留的邀请与本机同意能力用于管理员内部工作流，不授予自主运行能力。

需要让朋友或协作者的 AI 客户端临时协助排查机器问题，但不想提供管理员账号或永久配对？

1. **生成一次性邀请**：在控制台「设备与项目 → 邀请朋友」中，选择已有客户端授权、允许请求的权限上限与最长时长，生成 10 分钟有效的邀请命令。
2. **本机启动协助**：设备持有人在自己的终端运行复制的命令：
   ```sh
   homeagent assist "https://mcp.example.com/assist#id=...&token=..."
   ```
3. **本机逐项审批**：设备持有人在本地 Runner 中添加 **1–16 个项目目录**，逐项目设置只读/文件写入与可执行程序白名单，并选择统一时长（30 分钟 / 2 小时 / 8 小时）。
4. **随时立即停止**：仅在本机最终批准后才开放访问；本机点击「立即停止」、退出、到期或断线都会立刻终止全部托管任务并收回访问。详见 [远程协助指南](docs/REMOTE_ASSIST.zh-CN.md)。

## MCP 工具

公共 `/mcp` 仅开放 `delegate_run`、`steer_or_reply`、`resolve_approval`、`inspect_runs`、`list_runners`，并按当前授权裁剪。

### 保留的管理员与 Runner 内部工具

下表包含内部能力；文件、进程和 Git 工具不属于公共 MCP 接口。

| 类别 | 工具列表 |
| --- | --- |
| **发现与接续** | `list_devices`, `get_project_context`, `save_project_note` |
| **文件与代码编辑** | `list_directory`, `read_file`, `read_files`, `write_file`, `create_directory`, `move_file`, `get_file_info`, `search_files`, `edit_block`, `edit_files`, `apply_unified_diff`, `get_edit_transactions`, `recover_edit_transaction` |
| **LSP 与代码智能** | `lsp_document_symbols`, `lsp_workspace_symbols`, `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_diagnostics` |
| **进程与持久终端** | `start_process`, `run_command`, `wait_process`, `read_process_output`, `tail_process_output`, `write_process_input`, `list_processes`, `stop_process`, `start_shell`, `run_shell`, `list_shells`, `stop_shell` |
| **异步委托** | `delegate_run`、`steer_or_reply`、`resolve_approval`、`inspect_runs`、`list_runners` |
| **本地协同桥** | `ha_set_followup`、`ha_delegate_peer`、`ha_send_outbox`、`ha_permission_gate` |
| **Git 工作流** | `git_status`, `git_diff`, `git_log`, `git_add`, `git_commit`, `git_commit_paths`, `git_branches`, `git_switch_branch`, `git_fetch`, `git_pull`, `git_push` |

公共委托按 scope、设备／项目和工具授权裁剪；Server 持久化调度，出站 Runner 本地执行，无需客户端轮询领单。详细文件/进程工具保留为管理员内部能力，详见 [v2 运行时配置](docs/RUNTIME.zh-CN.md)。

所有机器工具均通过 `projectId` 指定项目（当多台已授权设备同时在线时还须指定 `deviceId`）。进程采用由启动客户端主体和项目共同拥有的任务 UUID（不接受任意系统 PID），并通过 Linux 进程组或 Windows Job Object 管理子孙进程。详见 [日常开发工作流](docs/DEVELOPMENT_WORKFLOW.zh-CN.md) 与 [工具参考](docs/TOOLS.zh-CN.md)。

### 双层 Web 权限管理

最终可执行能力始终取 **设备权限上限 ∩ 客户端授权范围** 的交集：

- **设备权限**：为每个项目配置根目录（或显式开启设备级文件访问）、命令允许列表（或显式开启任意程序执行）、Git 本地写入、`fetch`/`pull` 网络访问及独立的 `push` 权限。
- **客户端权限**：随时在线调整已有 OAuth 或 PAT 凭据可访问的设备、项目、Scope（`read` / `write` / `execute` / `git`）、具体工具以及高级权限开关，无需重新签发或复制凭据。
- **临时提权**：设备与客户端权限均支持分钟级有效期；到期自动取消在途调用、停止托管任务并恢复原权限配置。

## 项目结构与文档导航

```text
bin/            # homeagent-server 与 homeagent 的 CLI 入口
src/
  shared/       # 版本化通信协议、工具契约与权限范围定义
  runtime/      # 持久化事件、会话、定时器、审批、记忆与 Outbox
  server/       # MCP HTTP 传输、WebSocket 枢纽、OAuth、配对、SQLite 与运行时 API
  runner/       # 主动外连 Runner、本地 CLI 适配器、权限门与文件/进程/Git 执行器及 TUI
public/         # Web 控制台前端资源（无外部 CDN 或字体依赖）
deploy/         # Caddy 与 Nginx 反向代理配置示例
scripts/        # 密钥初始化、SQLite 在线备份与发布合规检查脚本
tests/          # 安全、工具、TUI 及端到端 MCP/WebSocket/OAuth 集成测试
runtime/        # Windows Job Object 进程树监管程序源码
licenses/       # 锁定的生产依赖许可证文本
```

| 文档 | 说明 |
| --- | --- |
| [文档索引](docs/README.zh-CN.md) | 全部使用、运维、安全与设计文档总览 |
| [本地 CLI 运行时](docs/RUNTIME.zh-CN.md) | CLI 配置、异步委托、Scope、定时器、审批、记忆、通知与恢复 |
| [部署与运维](docs/DEPLOYMENT.zh-CN.md) | Docker Compose、Caddy、Nginx、Cloudflare Tunnel、配对、自启动与备份恢复 |
| [AI 客户端连接](docs/CLIENTS.zh-CN.md) | Claude、ChatGPT、Cursor 及 MCP SDK 接入指南 |
| [日常开发工作流](docs/DEVELOPMENT_WORKFLOW.zh-CN.md) | 命令别名与环境配置、按行读取、多文件原子编辑、恢复日志与工作流边界 |
| [远程协助指南](docs/REMOTE_ASSIST.zh-CN.md) | 一次性邀请、多项目本机审批、独立到期与安全边界 |
| [工具与配置参考](docs/TOOLS.zh-CN.md) | 工具参数、Scope、分页限额与管理端 API |
| [架构与技术选型](docs/ARCHITECTURE.zh-CN.md) | 模块划分、信任边界、消息协议、持久化与并发控制 |
| [安全模型](SECURITY.md) | 命令执行的真实权限边界、默认限制与漏洞报告方式 |
| [验证记录](docs/VALIDATION.zh-CN.md) | 已执行的自动化验证与环境验收范围 |
| [参考项目对比](docs/COMPARISON.zh-CN.md) 与 [源码审计](docs/WEBCODEX_CODE_AUDIT.zh-CN.md) | 与参考项目的架构对比及 29 个工具域逐项映射 |

## 源码开发与验证

需要修改源码时可从仓库直接构建运行（日常使用推荐上方的 npm 包或 Docker Compose）。事件运行时默认关闭；委托任务前请按[运行时指南](docs/RUNTIME.zh-CN.md)设置 `HOMEAGENT_RUNTIME_ENABLED=true` 并绑定项目 Scope：

```sh
git clone https://github.com/jhxxr/HomeAgent.git
cd HomeAgent
npm ci
npm run build
npm run init
npm run server
```

提交改动或发布前请运行完整验证套件：

```sh
npm run verify
npm run notices:check
npm audit --omit=dev --audit-level=high
```

开发规范详见 [CONTRIBUTING.md](CONTRIBUTING.md)，源码归档与双包 npm 发布检查详见 [开源与发布检查](docs/OPEN_SOURCE.zh-CN.md)。

## 安全说明与许可证

- **执行安全边界**：目录白名单策略严格约束内置文件工具，并始终保护 Runner 私有配置与凭据。但**可执行程序允许列表不构成操作系统沙箱**——一旦授权解释器、Shell 或构建工具，被执行的命令即拥有 Runner 运行账户的实际系统权限。生产或高风险环境请使用独立低权限系统账户、容器或虚拟机隔离。详见 [SECURITY.md](SECURITY.md)。
- **开源许可证**：项目源码采用 [MIT License](LICENSE) 授权，第三方运行依赖保留各自许可证（见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。本项目独立开发，与 WebCodex、Desktop Commander 或任何 AI 客户端厂商无关。
