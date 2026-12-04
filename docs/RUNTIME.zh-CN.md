# 常驻控制面与本地 CLI 运行时

[English](RUNTIME.md) · **简体中文**

Server 管理 SQLite WAL 事件队列、定时器、会话指针、审批和 Outbox；出站 Runner 在开发机上启动当前用户已经登录的 Claude Code、Codex 或 Pi。完整会话保留在本地 CLI，Server 记录指针、进度摘要、工作树和 Diff 统计。

设计依据见[完整方案](ALWAYS_ON_V2_PLAN.md)，任务边界和验收见[施工计划](ALWAYS_ON_V2_EXECUTION.md)。既有历史记录和管理员调试能力保留；对外 MCP 移除工单认领、续租、多角色和逐文件操作。

## 启动与配置

```sh
npm ci
npm run build
npm run init
# 配置 .env 后启动 Server
npm run server
# 开发机运行匹配版本 Runner
node bin/runner.mjs
```

```dotenv
HOMEAGENT_RUNTIME_ENABLED=true
HOMEAGENT_EXECUTION_MODE=local_cli
HOMEAGENT_DEFAULT_HARNESS=codex
HOMEAGENT_MAX_TURNS_PER_RUN=20
HOMEAGENT_MAX_RUNS_PER_HOUR=12
```

在各 Runner 安装并登录官方 CLI。发现程序识别原生可执行文件并安全解析 npm 垫片，不使用隐式 shell。子进程继续使用 Windows Job Object / Unix 进程组监管；取消、权限变化和断线均回收进程树。

Pi 当前支持受控读取与夜间记忆建议，由 Runner 自带可信扩展在读取前核对权限；禁用写入、命令、外部扩展、MCP、自动上下文发现和未过滤的递归搜索。实施修改和桥接 follow-up 请选 Claude 或 Codex。Claude 的读取也进入 Runner 权限门；原生 Glob/Grep 暂停开放，避免只检查目录入口而遗漏禁读后代。

本地模式不需要 Server 模型 API Key。既有模型驱动供显式 `legacy` 模式与测试注入使用。订阅额度、支持范围和费用由供应商账号规则决定；HomeAgent 不提取 OAuth 令牌，也不承诺特定额度。

## 项目与续聊

先配对 Runner、配置项目目录，再将一个 Scope 绑定到准确设备/项目，例如 `<device-id>:my-project`。旧 `proj:` 名称仍兼容。同一工作区不能通过多个 Scope 绕过串行限制。写入、执行和 Git 权限同时受设备与 Scope 限制；目录或权限版本变化后需要重新保存绑定。本地 Shell 操作要求设备项目命令模式为 `unrestricted`、Scope 执行和 Git 授权，以及设备 Git 写入／网络／推送全部开启；每次操作仍需审批。这样任意脚本无法绕过较窄的 Git 开关。文件编辑和受控读取无需完整 Shell 授权。

新运行默认创建独立 Git worktree；续聊复用工作树和原生会话 ID。切换引擎保留工作树，通过上轮摘要和 `.homeagent/MEMORY.md` 接力，重新创建供应商会话。不同 Scope 可并发，重复 delivery ID 不启动第二份任务。工作树保留供检视，不自动丢弃修改。

取消后，同一 Scope 的下一轮等待旧 CLI 进程树清理完成，再重新核对当前授权；其他 Scope 可以继续运行。自动工作树创建禁用仓库 hooks 与 checkout filters，LFS 仓库可能保留指针文件。开发模式的 MCP 桥使用源码对应的 tsx loader，安装包使用编译后的 JavaScript。

## 对外五个 MCP 工具

OAuth/PAT 鉴权继续生效，`/mcp` 仅提供：

| 工具 | 核心参数 | 行为 |
| --- | --- | --- |
| `delegate_run` | `scope_key`、`prompt`，可选 `harness`、`isolated_worktree`、`dedupe_key` | 持久化入队，立即返回运行 ID |
| `steer_or_reply` | `run_id`、`message`，可选 `harness`、`dedupe_key` | 同一 Scope 会话续接 |
| `resolve_approval` | `approval_id`、`decision: approve/reject`、可选 `note` | 持久化决定，必要时入队恢复 |
| `inspect_runs` | 可选 `scope_key`、`run_id`、`limit` | 查看获授权运行、指针和审批 |
| `list_runners` | 无 | 查看获授权设备、项目别名和 CLI 版本 |

查询需要 read，派单和审批需要准确项目的 write；工具白名单继续收窄权限。Remote Assist 不能启动自主运行。完成后经面板/Outbox 异步返回，无需手机聊天连接持续等待。

## 两阶段审批

本地桥提供 `ha_set_followup`、`ha_delegate_peer`、`ha_send_outbox`、`ha_permission_gate`。受控操作经过 Runner 权限门；不支持可靠门控的机制拒绝执行。

审批卡先入库。前 45 秒批准让同一 CLI 原位继续；超时返回 `defer`，退出 CLI 并释放 ScopeWorker。四小时内批准冷冻结项目，会入队恢复事件并携带一次性命令摘要。Runner 校验规范化工具参数和工作树，只放行同一摘要一次。拒绝、过期、命令变化或重复审批不能授权重放。

## 定时器、共享记忆与投递

Follow-up 休眠期间不请求模型，唤醒同一会话；Schedule/Webhook 创建新会话。管理员定义的可执行文件/参数探针仅回传 SHA-256；输出未变不启动 CLI，探针失败保留待重试。夜间记忆维护默认 Server 本地时间 03:30。

每小时内重复执行的 Interval 或 Cron 计划必须配置探针；Cron 会检查完整分钟集合。夜间默认计划使用本地时区 Cron。会话冷冻结时，已经入队的后续唤醒保持 pending，审批决定和其他会话仍可推进。

Runner 初始化 `.homeagent/MEMORY.md`、`env-gotchas.md`、`recent-alerts.md`，索引硬限 200 行、25 KiB，拒绝链接和不安全路径。面板显示控制面快照。保存 `MEMORY.md` 会暂存并在此 Scope 下一次运行时同步到 Runner；其他面板文件保留为 Server 笔记。运行后回传 Runner 记忆镜像，完整供应商会话不上传。备份按需覆盖 SQLite、Server 记忆、Runner 工作树和原生会话。

三个已知笔记通过普通文件快照与主工作树同步，CLI 的直接编辑会在回合结束时带回；双边冲突保留并报错。原生工具可在权限门内访问这三个文件，同步元数据 `.ha-memory-sync.json` 保持私有。普通 Server 镜像只用于初始化，管理员明确保存的草稿才可替换现有索引；运行中保存的新草稿保留给下一轮，旧结果不会覆盖它。

Outbox 收到明确成功回执才记为发送：企微检查 `errcode=0`，Telegram 检查 `ok=true`，WebPush 保存各订阅回执。失败退避重试最多五次，相同指纹在 48 小时内去重。远端成功、落库前崩溃仍可能重复投递。常规正常定时检查静默。

至少 32 字符的 `HOMEAGENT_WEBHOOK_SECRET` 可启用签名 Webhook。路径 `/hooks/runtime/<encoded-scope-key>`，HMAC 输入 `v1\n<秒级时间戳>\n<scope-key>\n<delivery-id>\n<原始请求体>`。发送 `X-HomeAgent-Timestamp`、`X-HomeAgent-Delivery`、`X-HomeAgent-Signature: sha256=<hex>`；应用五分钟防重放和持久化幂等。浏览器管理继续要求登录、同源和 CSRF。

默认每轮 20 次、连续自唤醒五次、每 Scope 每小时 12 次、审批四小时，以及有界运行时间。重启保留待处理事件、定时器、指针和审批；结果不明的中断操作不盲目重放。

## 验证范围

构建后执行 `npm run check:harnesses` 可发现本机 CLI 版本，检查 Claude SDK 初始化、Codex 线程与桥接初始化、Pi 会话指针。该命令使用临时 CLI 状态，不发送模型提示、不导出凭据；不验证账号额度、模型推理或原生历史续接。Codex 尚未收到任何 turn 的空线程不会生成可恢复的 rollout。

真实两轮续聊入口为 `npm run test:harness-resume -- --live --harness codex`，可将引擎换为 `claude` 或 `pi`。只有显式 `--live` 才请求模型；不带参数或 `--help` 不发现 CLI、不请求模型。脚本在临时 Git 项目验证原生历史、会话指针和工作树复用，并输出脱敏 JSON。手机投递、审批与跨平台步骤见[外部验收操作单](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md)。

自动化使用临时 Git 仓库、本地 IPC、mock JSON/RPC 子进程和真实出站 WSS。真实账号 CLI 续聊、供应商权限和手机投递需要对应账号与工具；mock 测试不能代替外部验收。
