# HomeAgent

[English](README.md)

HomeAgent 供一位操作者把任务委派给可信开发机器。先部署自己控制的 Server，再配对主动向外连接的 Runner，最后连接 MCP 客户端。本机 CLI 使用机器上已登录的账号；外部模型服务仍会接收发送给它的提示和工具结果。

本机试用：

```sh
npm install -g homeagent-server
mkdir homeagent-server
cd homeagent-server
homeagent-server init
homeagent-server
```

打开控制台，使用 `npm install -g homeagent-runner` 安装 Runner，并在控制台配对和配置项目。Runner 凭据应放在共享目录之外。接入公网前，先配置稳定的 HTTPS 地址和反向代理。

- [部署与恢复](docs/DEPLOYMENT.zh-CN.md)
- [连接 MCP 客户端](docs/CLIENTS.zh-CN.md)
- [运行时操作](docs/RUNTIME.zh-CN.md)
  - 在 Agent 中为每轮选择模型和访问模式：只读、工作树或完全访问。
- [安全边界与私密报告](SECURITY.md)
- [参与开发和本地检查](CONTRIBUTING.md)
- [由代码生成的工具、协议和限制](docs/contracts.json)
- [文档审计与消融证据](docs/context-audit/REPORT.md)

接口细节以生成的契约为准；操作入口以控制台和 CLI 帮助为准。真实 CLI、订阅政策、客户端界面及手机通知，需要在实际使用环境中验收，仓库测试不能代替这些结果。

系统面向单一操作者。可信 Server 和获准运行的程序拥有其操作系统账号的权限，项目权限不提供操作系统沙箱。接入不完全由你控制的机器前，请阅读[架构取舍](docs/ARCHITECTURE.zh-CN.md)。

[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [发布历史](CHANGELOG.md) · [文档目录](docs/README.zh-CN.md)
