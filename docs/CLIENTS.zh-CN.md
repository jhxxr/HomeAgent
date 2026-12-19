# 连接 MCP 客户端

[English](CLIENTS.md)

在支持远程 Streamable HTTP 的客户端中填写 Server 的稳定 HTTPS `/mcp` 地址。在浏览器完成 OAuth，授权前核对 Server 地址、客户端身份、回调目标和所选项目。客户端菜单和账号资格会变化，请遵循当前客户端的远程 MCP 接入流程。

无法使用 OAuth 时，可在控制台创建范围明确的 PAT，以 Bearer 令牌形式放入客户端的私密凭据存储。不要写入共享项目配置、命令历史或截图。返回的内容会发送给你选择的模型服务。

用 `list_runners` 发现项目。`handoff_work` 提交 `scopeKey`、稳定的 `requestKey`、`goal` 和 `planning: {}` 即可自动分工；`planning.reviewHarness` 指定整体复核。手动时改交标题、方案、模块和完成条件。保存 `work.id`，浏览器用 `/?work=<id>#workspaces` 打开，关闭客户端不影响队列。

自动规划最多 8 个模块，重叠写入串行。各模块有 `writePaths` 时，交付后可从 `incrementalCandidates` 选 `affectedTaskIds` 修改，跳过规划、重新验收。`tasks` 切回手动。`preferences.routing: "adaptive"` 自动选引擎，`route` 显示依据。

`preferences.economy: true` 精简协作。`work.runBudget` 显示跨版额度。自动路由可选 `preferences.failover: true` 安全切换一次。

指定 `reviewHarness` 后可选 `preferences.recheckFixes: true`。阻断项修复后逐条复验，未通过不放行。查看 `work.reviewQuality`、`executionDependencies` 和 `handoff`。

自动验收须绑定 `verification: "command"` 和 `command: {"executable":"verify","args":["--csv"]}`，或 `verification: "artifact"` 和 `artifactPath: "reports/result.html"`（只验证该文件非空）。未绑定的条件仍需执行证据，另由操作者在网页核对候选成果。MCP 不能代答带 `acceptance` 的验收事项。

通过 `inspect_work` 取回方案、当前要求、成果、验证证据和未决问题。另一位已授权云助手可读取同一 ID，再用当前 `expectedRevision` 调用 `revise_work` 继续。`resolve_work_decision` 回答产品问题，不代替工具审批；`resume_work` 为暂停模块提供新证据或不同修复思路。提交结果不确定时，复用原请求标识和原参数；版本冲突时先读取最新要求。

管理员可通过已登录的 `POST /api/workspaces/:id/access-token` 创建单项工作凭据，交给另一客户端的私密凭据存储。该凭据只能访问这一项工作，不能调用通用项目委托工具；普通项目凭据仍按项目授权读取工作。

完成状态要求合成后的最终成果及对应验证证据。已接收、已执行、成果可取回和已取回分别记录；`inspect_work` 的 `acknowledgeRevision` 显式确认取回。自动文件编辑和已配置的安全验证命令，需要这项工作的明确设置与当前项目权限；其他操作沿用既有审批。特定云助手的主动递送、唤醒能力需要单独接入和真实账号验收。

单次运行仍可使用 `delegate_run`、`inspect_runs`、`steer_or_reply` 与 `resolve_approval`。入队确认不表示整项工作完成。

[生成的参数与权限](contracts.json) · [运行时操作](RUNTIME.zh-CN.md)

排障先查地址、证书、Runner 在线状态和授权。授权过期后重新发起 OAuth。协议测试不能代替真实客户端验收。
