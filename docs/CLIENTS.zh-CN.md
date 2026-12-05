# 连接 MCP 客户端

[English](CLIENTS.md)

在支持远程 Streamable HTTP 的客户端中填写 Server 的稳定 HTTPS `/mcp` 地址。在浏览器完成 OAuth，授权前核对 Server 地址、客户端身份、回调目标和所选项目。客户端菜单和账号资格会变化，请遵循当前客户端的远程 MCP 接入流程。

无法使用 OAuth 时，可在控制台创建范围明确的 PAT，以 Bearer 令牌形式放入客户端的私密凭据存储。不要写入共享项目配置、命令历史或截图。返回的内容会发送给你选择的模型服务。

用 `list_runners` 发现可用机器，再通过 `delegate_run` 提交任务。用 `inspect_runs` 查看已接收任务，通过 `steer_or_reply` 续聊，通过 `resolve_approval` 决定展示的动作。提交结果不确定时复用稳定投递标识；入队确认不表示任务完成。

[生成的参数与权限](contracts.json) · [运行时操作](RUNTIME.zh-CN.md)

排障时先检查公网地址、证书、Runner 在线状态及当前授权。授权过期或已消费后，从客户端重新发起 OAuth。协议测试成功不能代替特定账号和客户端版本的验收。
