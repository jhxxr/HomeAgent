# 外部验收

本地回归不能证明真实账号续聊、手机展示、目标操作系统或实际部署成功。[历史验收](ALWAYS_ON_V2_ACCEPTANCE_2026-12-04.md)只代表当时记录的结果。

在 Runner 的同一系统账号中安装并登录目标 CLI，构建后查看 `npm run test:harness-resume -- --help`。真实测试须显式传入 `--live --harness <引擎>`，会使用该账号的额度。检查机器报告中的两轮结果与清理状态；CLI 缺失、账号不可用或仅握手成功不能记为通过。具体判据由脚本验证。

## 多引擎工作空间

`npm run build` 后，`npm run test:workspace-live -- --fixture` 离线检查临时 Git、Runner、审批和四组 SQLite 断言。加 `--direct-delivery` 检查单文件直交。无参数仅显示说明。

离线性能复测用 `node scripts/test-workspace-live.mjs --fixture --independent-delivery`。在同一机器比较 `elapsedMs`，先确认两次 `checks` 全通过、`artifactSha256` 相同并已清理。每轮 `timing` 按毫秒累计固定基线、合成、工作树、记忆同步、指纹、验证和输出捕获；`scans` 是完整指纹次数，`verify` 不重复计算指纹耗时。离线结果不代表模型响应速度。

`promptBytes` 是适配器输入的 UTF-8 字节数，`contextBytes` 是其中的工作上下文 JSON。二者不相加，也不等于计费 Token。

真实验收会消耗所选 CLI 的账号额度，可能产生费用，CLI 自身可能保留历史。只在信任该机器和模型服务时运行：

```sh
npm run test:workspace-live -- --live --writer claude --reviewer codex
```

默认按实现、只读复核、最终交付执行，最多三次会话。追加 `--independent-delivery` 时改为实现、另一引擎交付两次会话，必须保持源码及成果摘要一致，重新跑完检查；这一模式不证明单独的只读复核通过。只认 `liveVerified: true`，检查 `scenario`、`checks`、`cleanedUp` 与每次会话记录。`elapsedMs` 含工作树与验证开销，`durationMs` 是适配器调用用时。输入 Token 包含缓存，未上报的用量或费用记为 `null`，CLI 估价不代表实际账单。

若 Claude 仅通过用户设置登录，先用 `node scripts/test-installed-claude.mjs --safe-user` 在临时配置和模拟服务上核对读写允许与拒绝，再按需为真实测试追加 `--claude-safe-user`。常驻 Runner 可在本机启动前显式设置 `HOMEAGENT_RUNNER_CLAUDE_SAFE_USER_SETTINGS=1`，仅影响工作空间的 Claude 会话。此模式让 CLI 自行读取用户配置（可能改变模型和服务端点），要求支持 `--safe-mode`，停用 Shell、MCP 与项目设置，通过标准输入输出逐次核对文件操作。默认仍隔离用户设置。不要把凭据写进仓库或验收报告。

用独立项目验收手机：主动启用通知，提交可识别的测试任务，分别记录服务回执和手机实际显示；点击通知后核对正确事件。再对可丢弃文件分别测试批准、拒绝、等待后恢复和重复决定。服务回执不代表已显示或已阅读。其他消息渠道也要分别观察。

在每个目标操作系统上检查服务启动、重启恢复、Runner 重连和进程清理。需要浏览器布局或 Docker 验收时，使用实际浏览器或部署环境。保留可复查的时间、版本、操作、预期与实际结果，不记录凭据、会话内容或私密路径。
