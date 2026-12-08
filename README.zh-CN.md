<p align="center">
  <img src="public/icon.png" width="128" height="128" alt="HomeAgent 图标">
</p>

<h1 align="center">HomeAgent</h1>

<p align="center">
  <strong>让 AI 连接你的开发机器。</strong><br>
  自托管 MCP 中继 · 本地主动执行 · 细粒度权限控制
</p>

<p align="center">
  <a href="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml"><img src="https://github.com/jhxxr/HomeAgent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/homeagent-server"><img src="https://img.shields.io/npm/v/homeagent-server?label=server&amp;color=0755ff" alt="Server npm 版本"></a>
  <a href="https://www.npmjs.com/package/homeagent-runner"><img src="https://img.shields.io/npm/v/homeagent-runner?label=runner&amp;color=0755ff" alt="Runner npm 版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-147a57" alt="MIT 许可证"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.14-339933" alt="Node.js 24.14 或更高版本"></a>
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

**HomeAgent** 是一套自托管的 [Model Context Protocol（MCP）](https://modelcontextprotocol.io) 中继与本地执行系统。你可以从浏览器或 MCP 客户端向自己信任的 Linux / Windows 开发机交办任务，不必让开发机暴露公网入站端口。

**Runner** 主动连接你部署的 **HomeAgent Server**，在开发机上调用已安装、已登录的 Claude Code、Codex 或 Pi。Server 负责排队、会话指针、审批、定时器、共享记忆和通知回执。本地 CLI 模式不需要在 Server 上配置模型 API 密钥；发送给外部模型服务的提示与工具结果仍会由该服务接收。

> **v2.3.3 更新**：控制台默认进入 **设备总览**，**Agent** 和 **工作空间** 都可从主导航直接打开。在工作空间交接完整方案，查看成果、选中位置追加修改，并逐项处理待确认事项。独立模块在隔离工作树并行执行，合成后的最终成果须满足已保存的完成条件。详见 [更新日志](CHANGELOG.md) 和 [云助手接入流程](docs/CLIENTS.zh-CN.md)。

## 核心特性

| 自己的机器，自己的控制权 | 面向日常开发工作流 |
| --- | --- |
| **自托管控制面**：Server、内嵌 SQLite 与审计日志部署在你自己的云服务器、家庭服务器或局域网。 | **Agent 对话**：开启或继续会话，选择引擎、模型与思考等级，在同一个对话里查看回复、工具结果和审批。 |
| **Runner 主动外连**：公网部署可通过认证的 `WSS` 连接开发机，无需在这些机器上做端口映射。 | **本地 CLI 编排**：Claude Code、Codex 或 Pi 使用 Runner 本机账号；新任务可在隔离 Git 工作树运行，续聊或跨引擎接力时保留工作目录。 |
| **双层权限模型**：设备项目和能力决定上限，OAuth／令牌只授权客户端需要的设备、项目和工具。 | **精确动作审批**：批准前核对本次命令、参数、工作树及 Diff；不会把一次批准变成后续命令的通行证。 |
| **可观察的执行记录**：控制台查看 Runner 在线状态、任务、命令输出和审计活动。 | **事件驱动的后续任务**：用定时器、共享记忆和通知回执处理周期性工作，不用让模型一直运行来轮询任务。 |

## 工作原理

```mermaid
flowchart TB
    Browser["操作者 · Web 控制台"] -->|"HTTPS"| Server["HomeAgent Server"]
    Clients["Claude / ChatGPT / Cursor"] -->|"HTTPS · Streamable MCP · OAuth / Bearer"| Server
    Server --- State["SQLite · 事件 · 定时器 · 审批 · 审计"]
    Runner["Linux / Windows Runner"] -->|"主动外连 WSS · 在已建立的连接中派发"| Server
    Runner --> CLI["本地登录的 Claude Code / Codex / Pi"]
    CLI --- Worktree["绑定的项目或会话工作树"]
```

- **协议兼容**：基于 MCP 官方 SDK 提供 Streamable HTTP（`/mcp`），兼容 `2026-07-28` 的发现与信封格式和 `2025` 客户端。连接前请按 [AI 客户端指南](docs/CLIENTS.zh-CN.md) 确认客户端支持的传输和认证方式。
- **认证体系**：控制台支持管理员密码或 [XAuth](https://github.com/jhxxr/XAuth) OIDC。客户端可用带 `S256` PKCE 的 OAuth 2.1 授权码流程或受限 Bearer 令牌；Runner 用一次性浏览器批准或配对码登记。
- **版本边界**：系统面向一位操作者，可连接多台 Runner 和多个项目。v2 的事件队列与 Agent 会话取代了 0.x 的工单认领、续租和看板。升级前先备份，并尽量同步升级 Server 和 Runner。

## 界面预览

**设备总览**是默认首页。主导航可直接打开 **Agent** 对话（`/#runtime`）、保留目标、成果和待确认事项的 **工作空间**（`/#workspaces`），以及各管理面板，切换时不离开控制台。

![HomeAgent 大屏控制台：客户端、MCP Server 与 Runner 拓扑，以及任务、权限和审计概览](docs/screenshots/dashboard.png)

*以下截图展示早期独立演示环境中的管理功能。v2.3 工作空间采用以成果为主体、操作逐步展开、详情按需查看的新布局。*

<details>
<summary><strong>查看手机端紧凑拓扑布局</strong></summary>

<img src="docs/screenshots/dashboard-mobile.png" width="360" alt="HomeAgent 手机控制台：客户端、MCP Server 与 Runner 同屏拓扑">

</details>

<details>
<summary><strong>查看设备权限设置与执行输出</strong></summary>

**设备权限** · 在浏览器配置项目目录、命令权限、Git 访问和临时授权。

![设备权限设置：项目路径、开发预设和 Git 权限](docs/screenshots/permissions.png)

**执行与输出** · 查看执行记录并读取受限长度的命令输出。

![任务管理：执行记录和测试输出](docs/screenshots/jobs.png)

</details>

## 快速开始

Server 与 Runner 是两个独立的 npm 包：

| 组件 | npm 包 | CLI 命令 | 安装位置 |
| --- | --- | --- | --- |
| **Server 与 Web 控制台** | [`homeagent-server`](https://www.npmjs.com/package/homeagent-server) | `homeagent-server` | 云服务器、家庭服务器或本机 |
| **Runner（开发机执行端）** | [`homeagent-runner`](https://www.npmjs.com/package/homeagent-runner) | `homeagent` | 要接入的 Linux / Windows 开发机 |

| 部署场景 | 推荐方式 |
| --- | --- |
| Linux 公网服务器长期运行 | Docker Compose、自有域名、Caddy 自动 HTTPS |
| 本机试用或已有 Node.js 环境 | npm 全局安装 `homeagent-server` |
| 已有 Nginx / Caddy 反向代理 | Server 监听 `127.0.0.1:3210`，由现有代理提供 HTTPS |

顺序是：**部署 Server → 配对 Runner → 开始一项工作或连接 MCP 客户端**。

### 1. 部署 Server

#### 方式 A：Docker Compose + Caddy（Linux 公网服务器）

准备 Docker Engine、Docker Compose v2 和 Git，将你的域名解析到服务器并放行 TCP `80` / `443`。示例固定到一个已发布的标签，更新版本见 [GitHub Releases](https://github.com/jhxxr/HomeAgent/releases)。

```sh
git clone --branch v2.3.3 --depth 1 https://github.com/jhxxr/HomeAgent.git
cd HomeAgent

# 用容器生成管理员密码与会话密钥，无需在宿主机安装 Node.js。
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/work" -w /work \
  node:24.22.1-bookworm-slim node scripts/init.mjs
```

编辑生成的 `.env`，保留随机生成的 `ADMIN_PASSWORD` 和 `SESSION_SECRET`，把示例域名换成你的域名：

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

Caddy 负责 HTTPS 和 WebSocket 代理。访问公网域名并用生成的管理员密码登录。默认 Server 端口 `3210` 仅绑定宿主机回环地址，SQLite 保存在 `server-data` 命名卷。已有 Nginx 的用法、升级及备份恢复见 [部署指南](docs/DEPLOYMENT.zh-CN.md)。

#### 方式 B：npm 原生运行（Linux / Windows 本机试用）

需要 **Node.js ≥ 24.14.0** 和 npm。在准备用于保存 Server 状态的目录运行：

```sh
npm install -g homeagent-server@latest
mkdir homeagent-server
cd homeagent-server
homeagent-server init
homeagent-server
```

- **本机访问**：浏览器打开 `http://localhost:3210`，密码是生成的 `.env` 中的 `ADMIN_PASSWORD`；SQLite 默认为 `data/server.sqlite`。
- **公网访问**：设置固定的 HTTPS `PUBLIC_URL`，将域名反代到本机 Server。按真实代理链设置 `TRUST_PROXY_HOPS`，保留 WebSocket 升级。后台服务应使用固定工作目录，详见 [部署与恢复](docs/DEPLOYMENT.zh-CN.md)。

### 2. 安装并配对 Runner

在开发机安装 **Node.js ≥ 24.14.0** 和 npm；使用 Git 操作或隔离工作树时也要安装 Git。

```sh
npm install -g homeagent-runner@latest
homeagent
```

1. **交互式登录**：在 Runner 中填入 Server 根地址和设备名称。用 `https://mcp.example.com`，不要加 `/mcp`。
2. **浏览器批准**：在已登录的浏览器打开一次性批准链接，核对设备名称，只批准准备共享的项目目录。
3. **建立连接**：批准后 Runner 主动连接并记住配置位置。之后可在控制台「设备与项目」管理项目路径和授权。

![HomeAgent Runner TUI：启动信息、连接状态和权限同步日志](docs/screenshots/runner-tui.png)

按 `?` 查看 TUI 帮助，可在设置页检查连接诊断和自启动。脚本与服务可用 `homeagent run --plain` 输出逐行日志。不要把 Runner 连接文件放进共享项目。

### 3. 连接 AI 客户端（只使用 Web Agent 时可跳过）

| 用途 | 公网部署示例 | 说明 |
| --- | --- | --- |
| **Web 控制台** | `https://mcp.example.com` | 管理员登录、设备总览、Agent 对话和权限设置 |
| **MCP 客户端地址** | `https://mcp.example.com/mcp` | Streamable HTTP 委派入口 |
| **Runner Server 地址** | `https://mcp.example.com` | 配对和主动连接使用的根地址 |
| **健康检查** | `https://mcp.example.com/health` | 检查健康状态、`version` 与 `runnerProtocol` |

在 MCP 客户端填写地址，用 OAuth 在浏览器完成授权；也可以在控制台签发受限令牌，并在支持 Bearer 的客户端填入 `Authorization: Bearer <token>`。只授予需要访问的设备、项目和工具。详见 [AI 客户端连接指南](docs/CLIENTS.zh-CN.md)。用 `homeagent-server --version` 和 `homeagent --version` 核对两端版本。

### 4. 开始一项持续工作

1. 设置 `HOMEAGENT_RUNTIME_ENABLED=true` 并重启 Server。在 Runner 本机安装、登录支持的 CLI，再通过「管理 → Agent → 绑定设备与项目」保存范围。
2. 在「我的工作」点击「开始工作」，选择项目，填写目标或粘贴商定的方案，核对方案与完成条件后开始。可选的自主操作设置仅对本项工作生效，仍受项目权限限制。
3. 打开成果，选中位置追加修改，或回答当前待确认事项；方案、证据和历史可在详情中查看。云助手可用 `handoff_work` 交接并保留同一工作 ID，详见 [客户端接入流程](docs/CLIENTS.zh-CN.md)。

### 保留的 Agent 对话

1. 在 Server 环境中设置 `HOMEAGENT_RUNTIME_ENABLED=true`，按部署方式重启或重建服务，以加载新配置。默认 `local_cli` 模式无需在 Server 配置模型 API 密钥。
2. 用运行 Runner 的账号安装并登录 Claude Code、Codex 或 Pi。完成 Runner 配对和设备项目配置。
3. 在 **Agent** 点击「绑定设备与项目」，保存运行范围，再发送任务。新对话默认使用隔离工作树；续聊保留已有会话的工作目录。
4. 选择引擎以及它上报的模型与思考等级。只读适合检查；审批模式按范围授权执行，并在需要时展示待批动作。可在对话或侧面板核对和决定审批项。

**原生完全访问默认关闭。** 只在可信 Runner 本机显式启用、设备与范围策略满足条件、且操作者每次发送确认时可用。该模式下 CLI 内置工具使用操作系统账号权限，不逐工具审批；它不是 worktree 开关，不会被普通续聊继承。使用前请阅读 [运行时操作](docs/RUNTIME.zh-CN.md)。

## AI 远程开发教程与提示词模板

先把目标机器、项目范围、希望得到的结果和允许的副作用写清楚。客户端通过 MCP 调用时，先用 `list_runners` 找到授权范围，再用 `delegate_run` 派单并保留回执中的 `run_id`。**入队不等于完成**；如果上一次提交的结果不确定，先用 `inspect_runs` 核对，需要重复提交时沿用同一个 `dedupe_key`。

### 常用提示词模板（可直接复制）

#### 1. 日常功能开发 / Bug 修复

```text
请通过 HomeAgent 处理 [我的开发机] 上的 [项目]。用 list_runners 找到准确的已授权范围，
通过 delegate_run 在隔离工作树交办 [具体任务]，并返回 run_id。
让本地引擎验证改动，总结涉及文件、测试结果与剩余风险。未经我同意不要提交或推送。
```

#### 2. 只读代码走查与问题排查

```text
调查 [项目] 中的 [现象]，选择只允许读取、没有写入与执行授权的范围。
给出可能原因、相关文件位置和修复建议。不要修改文件、运行程序或执行 Git 网络操作。
```

只有 `read` 的 MCP 授权可查看已有运行；发起新的分析任务仍需要派单工具的 `write` 授权。直接使用 Web Agent 时，可以为这轮选择「只读」。

#### 3. 跨会话断点续接

```text
先用 inspect_runs 核对 HomeAgent 运行 [run_id] 的状态和待批准动作，
再用 steer_or_reply 继续这个会话：[新要求或反馈]。
保留已有工作树，说明与上次结果相比的变化。切换引擎或创建新会话前先说明。
```

#### 4. 跑测并整理结果

```text
让 [项目] 的本地 Agent 在当前工作树执行约定的测试命令。
如需批准，先把准确命令、工作目录和风险展示给我。
报告失败项与 Diff 摘要，不动无关修改；结果不明确时先查运行记录，不要盲目重试。
```

## 远程协助

在具备相应内部集成的环境中，如果只需要临时协助，可以使用「邀请朋友」，不用共享管理员账号或永久配对对方的机器。

1. **生成邀请**：在「设备与项目 → 邀请朋友」中选择已有客户端授权、请求的权限上限和协助时长，生成短时有效的一次性邀请。
2. **本机运行**：设备持有人在自己的终端查看并运行生成的 `homeagent assist` 命令。命令包含一次性凭据，只应私下分享。
3. **本机批准**：设备持有人选择目标项目、核对允许的操作和时长，再批准协助。
4. **结束协助**：本机主动停止、断线或到期都会结束临时访问。详见 [远程协助指南](docs/REMOTE_ASSIST.zh-CN.md)。

Assist 凭据不获得公共 MCP 委派工具或原生完全访问；邀请不会跳过本机同意。

## MCP 工具

公共 `/mcp` 提供工作交接与单次运行委派工具，按当前设备、项目、单项工作及客户端授权裁剪：

| 工作工具 | 用途 | 所需客户端范围 |
| --- | --- | --- |
| `handoff_work` | 保存完整方案，以同一工作 ID 推进模块。 | `write` |
| `inspect_work` | 取回要求、成果、证据和未决问题。 | `read` |
| `revise_work` | 校验版本后，在原工作上追加修改。 | `write` |
| `resolve_work_decision` | 回答保存的产品决定，不代替工具审批。 | `write` |
| `resume_work` | 提供新证据或修复思路，继续暂停模块。 | `write` |

| 工具 | 用途 | 所需客户端范围 |
| --- | --- | --- |
| `list_runners` | 发现可见的 Runner 和项目范围。 | `read` |
| `delegate_run` | 为获准范围入队任务并返回运行标识。 | `write` |
| `inspect_runs` | 查看状态、摘要与相关审批。 | `read` |
| `steer_or_reply` | 在同一会话继续交办；可以指定另一引擎接力。 | `write` |
| `resolve_approval` | 批准或拒绝已保存的某一个确切动作。 | `write` |

底层文件、终端进程和 Git 操作保留为管理员／Runner 内部接口，不是公开的 v2 MCP 工具。参数和限制见 [工具参考](docs/TOOLS.zh-CN.md) 和 [由代码生成的契约](docs/contracts.json)。

### 双层 Web 权限管理

- **设备权限**：为每台 Runner 设置项目根目录、文件访问权限、可执行程序和 Git 授权。默认使用项目范围。
- **客户端权限**：OAuth／PAT 凭据只获得需要的设备、项目、Scope 和工具，不能突破设备上限。
- **运行范围与审批**：本地 CLI 操作还须符合绑定范围的授权；一次审批只覆盖该项操作，不会自动扩大设备或客户端权限。

## 项目结构与文档导航

```text
bin/            # Server 与 Runner 的 CLI 入口
src/
  shared/       # 版本化通信协议、工具契约和权限范围
  runtime/      # 持久事件、会话、定时器、审批、记忆与通知 Outbox
  server/       # MCP、WebSocket、控制台、OAuth、配对与 SQLite
  runner/       # 主动外连 Runner、本地 CLI 适配器、权限闸门与 TUI
public/         # Web 控制台资源
runtime/        # Windows Job Object 进程树监管程序源码
scripts/        # 初始化、备份、验证和打包脚本
deploy/         # Caddy 与 Nginx 反代示例
tests/          # 协议、权限、运行时与跨平台测试
licenses/       # 锁定的生产依赖许可证文本
```

| 文档 | 说明 |
| --- | --- |
| [文档索引](docs/README.zh-CN.md) | 中英文使用指南和参考入口 |
| [本地 CLI 运行时](docs/RUNTIME.zh-CN.md) | 工作树、访问模式、审批、定时器、记忆和通知 |
| [部署与运维](docs/DEPLOYMENT.zh-CN.md) | Docker、原生运行、反代、升级与备份恢复 |
| [AI 客户端连接](docs/CLIENTS.zh-CN.md) | MCP、OAuth、受限令牌和异步委派 |
| [日常开发工作流](docs/DEVELOPMENT_WORKFLOW.zh-CN.md) | 内部工具和开发边界 |
| [远程协助指南](docs/REMOTE_ASSIST.zh-CN.md) | 一次性邀请、项目选择和本机同意 |
| [架构](docs/ARCHITECTURE.zh-CN.md) 与 [工具参考](docs/TOOLS.zh-CN.md) | 模块划分、接口契约、工具与限制 |
| [验证记录](docs/VALIDATION.zh-CN.md) | 当前已验收的功能和环境范围 |
| [安全政策](SECURITY.md) | 执行边界与私下报告漏洞的方式 |
| [项目对比](docs/COMPARISON.zh-CN.md) 与 [源码审计](docs/WEBCODEX_CODE_AUDIT.zh-CN.md) | 参考设计与历史工具对比 |

## 源码开发与验证

从源码构建运行：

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

本地检查详见 [CONTRIBUTING.md](CONTRIBUTING.md)，打包与发布见 [发布准备](docs/OPEN_SOURCE.zh-CN.md)。仓库夹具不能代替对真实 CLI、模型供应商或 MCP 客户端的验收。

## 安全说明与许可证

HomeAgent 面向能够控制并信任 Server 与 Runner 账号的操作者。**项目范围和命令允许列表不是操作系统沙箱**。获准运行的 Shell、构建工具或完全访问模式下的 CLI 都拥有运行账号的实际系统权限。需要系统级隔离时，请使用独立的低权限账号、容器或虚拟机。妥善保管连接文件、模型凭据、备份和 SQLite 数据，审批写入或命令前先核对准确参数。详见 [安全政策](SECURITY.md)。

[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [发布历史](CHANGELOG.md)
