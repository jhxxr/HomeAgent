# HomeAgent v2 外部验收操作单

日期：2026-12-04。配合[本轮验收记录](ALWAYS_ON_V2_ACCEPTANCE_2026-12-04.md)与[运行时说明](RUNTIME.zh-CN.md)使用。

自动回归使用本地假 CLI、真实 Git/IPC/WSS 和注入的投递服务。下面的真实账号续聊、手机通知及其他操作系统验收仍需在对应环境执行，不能由握手或模拟回执代替。

## 真实 CLI 原生续聊

先在运行 Runner 的同一系统账户中安装并登录目标 CLI，再从源码仓库构建：

```sh
npm run build
npm run check:harnesses
npm run test:harness-resume -- --help
```

上述命令不发送模型提示。真正的两轮续聊必须显式选择引擎并传入 `--live`；每个选择的引擎会请求两轮模型，使用该 CLI 当前账户的额度或计费方式：

```sh
npm run test:harness-resume -- --live --harness codex
npm run test:harness-resume -- --live --harness claude
npm run test:harness-resume -- --live --harness pi
```

也可重复 `--harness` 在一次运行中验证多个引擎；默认每轮超时 120 秒，可用 `--timeout-ms 300000` 调整。默认使用已有 `dist`；源码调试可选择 `--runtime source`。

脚本创建临时 Git 项目与隔离工作树，第一轮只记住随机短标记，退出 CLI 后在同一工作树启动新进程，第二轮只传原生会话指针并询问前轮标记。第二轮提示、文件、环境和共享记忆均不携带该标记。脚本拒绝工具审批、投递、委托和定时器操作，结束后检查并移除自己的临时项目。原生会话历史仍由 CLI 的常规配置目录管理。

通过要求：

- 进程退出码为 0，JSON 报告中 `status` 为 `pass`、`realModelResumeVerified` 为 `true`。
- 每个引擎完成两轮，`markerRecalled`、`vendorSessionReused`、`worktreeReused`、`temporaryProjectUnchanged` 均为 `true`。
- `temporaryDirectoryRemoved` 为 `true`；报告不包含模型正文、标记、认证内容、原生会话 ID 或本机目录。

不带参数只返回 `not_run`；`--help`、参数错误与缺少 `--live` 不发现 CLI、不加载认证、不请求模型。CLI 缺失或账号不可用应如实记为未通过。

## 手机投递与审批

准备一个单独的测试项目与 Scope。Server 的 `PUBLIC_URL` 应为当前实际可访问的 HTTPS 地址，设备在线且权限已应用；手机登录同一控制台。WebPush 签名密钥自动持久化在 Server 数据库，备份时保留该数据库。

1. 在手机运行时面板点击“启用浏览器通知”，通过浏览器通知授权，确认显示已订阅。对于页面提示需要添加到主屏幕的设备，先按提示操作。
2. 从测试 Scope 提交只回复唯一验收标记的普通任务，将手机控制台切到后台。核对任务事件为 `done`，Dashboard Outbox 与对应的 `webpush` 项均为 `sent`。
3. 手机必须实际出现通知；锁屏只应看到通用提醒。点击后打开本站运行时面板，再在登录后的面板核对任务结果与事件 ID。
4. 在测试项目申请修改一个可丢弃的测试文件。在手机检查待批卡的准确路径、内容预览及操作，再批准一次。45 秒内批准应继续原回合；超过热等待窗口但未过四小时有效期的批准应产生一次恢复事件。重复批准应返回已处理。
5. 对另一项测试修改选择拒绝，核对测试文件未被该操作修改；关闭浏览器通知后，再核对该浏览器不再收到后续提醒。

若启用企微或 Telegram，在私有 `.env` 中分别配置 `HOMEAGENT_WECOM_WEBHOOK`，或同时配置 `HOMEAGENT_TELEGRAM_TOKEN` 与 `HOMEAGENT_TELEGRAM_CHAT_ID`，然后重启自己的测试 Server。重复任务结果投递，分别核对对应 Outbox 项为 `sent`，且手机中实际出现同一任务的消息。

`sent` 表示下游服务返回明确成功回执，不等同于手机已经显示或操作者已读。外部验收需要同时记录服务回执与手机观察结果。浏览器订阅地址、加密密钥、Cookie、机器人令牌和 Webhook 地址不写入验收记录。

## 重启与跨平台

在各目标操作系统中重复真实续聊与手机操作；记录 Node 与三个 CLI 的版本。暂停或断开正在执行的测试 Runner，确认任务停止且结果不明的原事件不自动重放；重新连接后，通过显式回复复用保存的原生会话和工作树。

对冷冻结审批，在批准前重启测试 Server；批准后应只恢复一次。对已经领取一次性放行摘要但执行结果丢失的任务，重启后必须保留结果不明状态，由操作者检视测试工作树，不能自动再次执行。

## 结果记录

每次执行记录日期、操作系统、Node/CLI 版本、脱敏脚本报告、事件 ID、Outbox ID、渠道与手机观察结果。失败记录报告中的阶段/错误码及是否保留现场，避免复制 CLI 原始日志中的认证信息。

| 项目 | 本轮状态 | 通过证据 |
| --- | --- | --- |
| Claude / Codex / Pi 真实两轮续聊 | 未执行 | 对应 JSON 报告及退出码 |
| 手机 WebPush 结果与审批 | 未执行 | Outbox ID、实际通知与审批结果 |
| 企微 / Telegram（如启用） | 未执行 | 对应服务 ACK 与手机消息 |
| Linux / macOS 实机 | 未执行 | 对应环境的回归与真实续聊记录 |

填写通过证据后再修改状态。脚本、单元测试或协议握手通过不改变本表的真实环境验收状态。
