# HomeAgent v2 本地 CLI 编排施工计划

依据：`ALWAYS_ON_V2_PLAN.md`（用户提供的完整方案）。2026-12-04 开始，分支 `feat/v2-always-on-runtime`。

本轮增量补齐、实际基线与四个 sub agent 的文件分工见 [2026-12-04 验收计划](ALWAYS_ON_V2_ACCEPTANCE_2026-12-04.md)。下方 456 项测试记录属于此前验收，不代表当前工作区的最新结果。

## 基线与决策

- 当前工作区存在未提交的 v2 五原语实现，保留全部现有成果和历史记录。
- 已有 SQLite WAL、作用域绑定、出站 WSS、权限撤销、进程树监管、定时器、Outbox 和原生面板可复用。
- 关键变化：生产执行改由 Runner 直接驱动 Claude/Codex/Pi，本地 CLI 持有真实会话，Server 仅维护事件、指针、摘要和审批。
- SQLite 继续使用 `runtime_` 表前缀，采取增加字段/表的迁移，不删除用户历史数据。
- 原有底层工具保留作管理员本地调试接口；对外 `/mcp` 收敛为五个委托工具。
- 不新增运行时依赖，不发布、不部署，不调用付费真实模型进行测试。

## 并行任务与写入范围

| 任务 | 写入范围 | 验收 |
| --- | --- | --- |
| A 三引擎适配器 | `src/runner/harnesses/` 的 resolver、adapter、process、types、index；对应新测试 | Windows npm shim 安全解析，JSON 管道、恢复、审批、异常退出和进程回收 |
| B 本地桥与工作树记忆 | 同目录的 `ha-local-bridge.ts`、`local-ipc.ts`、`worktree-manager.ts`、`shared-memory.ts`；对应新测试 | IPC 上下文绑定，四工具 MCP 桥，工作树复用和路径边界，记忆硬上限 |
| C 持久化与审批 | `src/runtime/store.ts`、`types.ts`、`config.ts`、SQL；`src/server/runtime/approval-gate.ts`、`limits.ts`；对应新测试 | 指针迁移、每小时 12 次熔断、45 秒热等/冷冻结、4 小时 TTL、一次摘要恢复 |
| D 联邦 MCP | `src/server/mcp.ts`、`src/shared/delegation.ts`；新测试及现有 MCP 测试更新 | 五个异步工具，OAuth/PAT 授权，幂等提交，跨权限拒绝 |
| E 三栏面板 | `public/runtime*`、`src/server/runtime-view.ts`；面板测试 | 引擎选择、按项目运行时间线、审批 Diff、记忆/定时器检视 |
| F 旧 MCP 回归迁移 | `tests/coding-workflow.test.ts`、`permissions.test.ts`、`protocol.test.ts`、`parity.test.ts` | 管理员底层操作改走受限 Hub 内部调用，保留真实五工具 MCP 与协议握手验证 |
| 主代理 集成 | 新 WSS 协议、`Agent`/`Hub`、Runner 调度、Server inbox worker、运行时门面、路由、文档、打包与集成测试 | `events -> run.execute -> CLI -> run.finished -> outbox`，续聊、跨引擎接力、取消和重连 |

## 依赖与实施顺序

1. 固定 `src/shared/protocol-v2.ts` 双向消息；并行启动 A–E。
2. 主代理接通 WSS 和 Runner/Server 生命周期；各任务只修改分配文件。
3. 集成审批状态机、摘要一次放行、定时器及共享记忆；更新用户配置和说明。
4. 每个模块执行针对性测试；集成执行 TypeScript、构建、完整测试和发布检查。
5. 最终记录已验证行为、尚需真实 CLI/手机渠道验证的部分，不将 mock 验证描述为真实订阅会话成功。

## 状态

- [x] 完整方案入库，现状和架构差异确认，创建施工分支。
- [x] A–F 并行实现和针对性测试。
- [x] 主线闭环、审批恢复和跨引擎共享上下文。
- [x] 完整 `npm run verify`：456 项通过，0 失败，0 跳过；类型、构建和发布文件检查通过。
- [x] npm 双包与安装后冒烟检查：Server/Runner 2.0.0 安装、CLI 垫片、真实 Server、页面资源、配对与项目配置应用均通过。
- [x] `npm run notices:check` 与最终 `npm run release:check` 通过；`git diff --check` 无错误。

验证日期为 2026-12-04，本地环境为 Windows、Node 24.14.1。生成的本地安装包为 `release/homeagent-server-2.0.0.tgz` 与 `release/homeagent-runner-2.0.0.tgz`；本轮未执行 npm publish、部署或 Git 提交，随后这些成果已合入 `main` 并以 `v2.0.0` 标签发布。

## 集成结果与验收边界

- Server 默认采用 `local_cli`，无需模型 API Key；显式 `legacy` 和注入驱动保留用于旧记录与回归验证。
- 公共 MCP 只开放五个委托工具；底层 Runner 工具仍受原有授权边界约束，通过管理员内部入口使用。
- 本地会话指针采用增量表迁移；恢复原生会话与工作树，切换引擎时传递摘要和共享记忆，不上传完整供应商对话。
- 45 秒热审批与冷冻结均已接通；摘要绑定工具、执行参数和工作树，仅可消费一次；审批 TTL 不超过四小时。
- Codex 审批关联 thread/turn/item 的命令或补丁快照，拒绝缺失、越界、链接和受保护路径。自动工作树基础 Git 调用禁用仓库钩子。
- Dashboard 结果与审批经 Outbox 转发至已配置的 WebPush、企微、Telegram，分别记录下游回执；模拟回执测试不向真实渠道发送消息。
- Pi RPC 当前不能可靠门控写操作，因此只读运行，并禁用写入、命令、MCP 扩展；修改任务及桥接调度使用 Claude/Codex。
- `MEMORY.md` 面板修改暂存至下一轮运行同步，其他面板文件为 Server 笔记。夜间只读运行提交有界索引建议，由 Runner 应用并回传镜像。
- 自动验收覆盖真实临时 Git 仓库、本地 IPC、模拟 CLI 子进程和真实出站 WSS；真实账号 CLI、Linux/macOS 实机及手机渠道仍需外部验收。
- 本轮结束时全部改动保留在施工分支，未提交、未发布、未部署；工作区原有未提交成果保留。随后这些改动已合入 `main`，并以 `v2.0.0` 标签发布。
