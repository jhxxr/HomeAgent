# HomeAgent v2 并行补齐与验收计划

依据：用户附件 `homeagent_v2_complete_plan.md`；与仓库中的 `ALWAYS_ON_V2_PLAN.md` SHA-256 一致。日期：2026-12-04。分支：`feat/v2-always-on-runtime`。

当前工作区已有大量未提交的 v2 实现。本轮在这些成果上增量施工，保留用户改动和数据库历史，不发布、不部署。

## 当前基线

- Node.js 24.14.1，TypeScript strict，SQLite WAL，现有 Server/Runner 双包。
- `npm run check`：通过。
- 本轮开始时的 `npm test`：464 项，458 通过、6 失败、0 跳过；失败均为 Pi 适配器的 `get_commands` 握手超时。
- `ALWAYS_ON_V2_EXECUTION.md` 中的 456 项通过是此前记录，不能代替本轮验收。

## 并行分工

| 负责人 | 独占写入范围 | 本轮目标 |
| --- | --- | --- |
| Agent A | 三个 CLI adapter、resolver、harness-process、Pi permission extension、types/index；适配器与解析测试、CLI fixture | 修复 Pi 基线失败，核查 JSON/RPC、原生会话恢复、审批中断和进程树回收 |
| Agent B | 本地 MCP 桥、IPC、worktree-manager、shared-memory、local-git；桥与工作树测试 | 修复跨工作树记忆传递、路径/大小限制、资源关闭与工作树复用缺口 |
| Agent C | runtime store/types/config/timers/outbox、schema-v2.sql、approval-gate/limits；对应原语测试 | 核查持久化迁移、热/冷审批、单次摘要、定时器重启与回执幂等性 |
| Agent D | MCP/delegation、runtime 页面与浏览器模型/样式；MCP 与 UI 测试 | 补齐五工具委托与三栏面板的授权、续聊、审批展示和异步响应一致性 |
| 主代理 | ServerRuntime、InboxWorker、Hub、Runner Agent/HarnessRuntime、共享 WSS 协议、routes、集成测试、文档/打包 | 保持并行文件边界，验证端到端执行、取消、重连、审批恢复与跨引擎交接 |

各 agent 直接修改共享工作区内分配的文件，其他范围的接口需求交由主代理整合。各 agent 运行针对性测试，完整构建与全量验收由主代理执行。

## 验收顺序

1. 固定已有协议与模块接口，修复可复现失败及方案中的行为缺口。
2. 验证 `events → run.execute → Runner CLI → run.finished → outbox`，同一 scope 串行、不同 scope 独立运行。
3. 验证会话/工作树续接、跨引擎摘要与记忆、取消和权限撤销、热审批及冷恢复、定时 probe。
4. 运行 `npm run verify`、许可证一致性检查和双包安装冒烟；检查 `git diff --check`。
5. 记录本轮实际结果与剩余外部验收项。模拟 CLI 与渠道回执不计作真实账号模型、手机渠道或其他操作系统的实测。

## 本轮进度

- [x] 读完方案，核对仓库和当前分支，保留已有工作区。
- [x] 完成类型与完整测试基线，定位 6 项 Pi 失败。
- [x] 启动 4 个 sub agent，按文件边界并行施工。
- [x] 合并各模块修复，完成端到端回归。
- [ ] 完成构建、完整测试、发布文件和安装包验收。
- [ ] 更新实际结果与剩余限制。

## 已整合的关键修复

- 修复 Pi 基线握手失败，保留可信读取扩展的准确来源验证；补齐 Codex 会话恢复、消息归属和错误处理。
- 修复源码 Runner 的 MCP 桥启动；同一 scope 的取消清理与后继执行串行，并在开始前重查授权。
- 跨工作树同步三个共享记忆文件，保留原生编辑和冲突；只开放三个已知笔记，同步元数据保持私有。Server 镜像只初始化缺失索引，管理员草稿单独标记，旧运行结果不能覆盖新保存的草稿。
- 热审批严格遵守截止时间与四小时 TTL；冷恢复校验和单次摘要领取合并为事务，旧 Outbox 回调不能覆盖恢复后的状态。
- 检查完整 Cron 分钟集合，高频计划必须配探针，无效表达式返回 400；默认夜间计划使用本地时区 Cron。
- 已入队的本地 CLI follow-up 遇到冷冻结保持 pending，审批事件和独立会话可继续；保留显式 legacy 模式的既有行为。
- 五个 MCP 工具按当前有效项目授权动态可见；无普通项目授权的 Assist-only 凭据不展示自主委托工具。面板修复迟到响应、审批恢复和排队会话分配的一致性。

## 本机 CLI 协议检查

`npm run check:harnesses` 已通过：Claude Code 2.1.336 SDK 初始化、Codex CLI 0.174.0 线程与 MCP 桥、Pi 1.8.0 会话指针与可信读取扩展来源证明。检查使用临时 CLI 状态，`modelPromptsSent: 0`；未将空线程握手计作原生会话续聊成功。

## 继续施工与第二轮验收

根据用户继续多 subagent 施工的要求，新增四项并行任务：真实续聊验收入口、工作树与记忆异常处理、投递与审批持久化、MCP 与面板并发一致性。主线负责断线/取消边界、接口整合及最终验收。

本轮首遍全量回归为 558 项、554 通过、4 失败、0 跳过；四项失败均为施工期间新增的工作树/记忆缺陷复现。该记录保留修复前证据，最终结果以下文为准。

本轮新增修复与验收入口：

- CLI 取消或撤权与最终结果相撞时，重新检查当前执行权；迟到结果不能被记为成功或应用夜间记忆建议。真实 WSS 断线后不自动重放原事件，显式续聊复用原生会话与已保存工作树。
- 工作树创建和登记失败时清理本次创建且仍无用户改动的资源；共享记忆重新校验主工作树身份，并在写入前检查完整笔记批次。
- WebPush 为每次订阅登记及投递重试加上独立身份，迟到失败不能删除新登记的订阅；投递前复核取消、过期和换密钥状态，重启后保留部分成功 ACK。热审批在执行上下文已变化时转入持久化冷恢复。
- 面板同毫秒指针、引擎切换、定时器修改和迟到请求按当前读取/修改顺序处理；增加同步与会话读取重试入口。MCP 五工具补测鉴权后撤权和恢复/交接会话归属。
- 新增 `GET /api/runtime/events/:id?scopeKey=...`，经管理员登录并校验精确 Scope 后返回事件。面板据此找回被全局 100 条及项目 200 条时间线挤出的排队会话。
- 新增 `npm run test:harness-resume`。只有明确传入 `--live` 和 `--harness` 才运行真实两轮模型；默认、帮助和缺少 opt-in 的入口不发现 CLI、不请求模型。离线 fixture 验证三个实际 adapter，未执行真实模型请求。

当前复验结果：

- 类型检查与干净构建通过。
- 本机 Claude / Codex / Pi 三种协议握手通过，`modelPromptsSent: 0`。
- 112 个锁定生产依赖的许可证声明一致；发布清单、凭据模式和本地 Markdown 链接检查通过；`git diff --check` 无错误。
- 本轮两份 Server / Runner 2.0.0 npm 包重新生成，隔离安装、CLI shim、实际 Server、Dashboard 资源、配对、配置记忆和 Runner 项目应用冒烟均通过。
- 最终全量回归：591/591 通过，0 失败、0 跳过；`npm audit --omit=dev --audit-level=high` 为 0 漏洞。

真实账号续聊、手机投递及 Linux/macOS 实机仍未执行；可直接依照[外部验收操作单](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md)继续。全部成果保留在当前工作区，未提交、发布或部署。
