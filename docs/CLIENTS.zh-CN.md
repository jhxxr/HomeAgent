# AI 客户端连接

[English](CLIENTS.md) · **简体中文**

原核对日期：2026-10-26。客户端界面和账户权限可能变化；本项目不提供模型服务，也不要求模型 API Key。

公共 MCP 使用[运行时指南](RUNTIME.zh-CN.md)中的五个委托工具：`list_runners` → `delegate_run` → `inspect_runs`，再按需 `steer_or_reply` 或 `resolve_approval`。[开发工作流](DEVELOPMENT_WORKFLOW.zh-CN.md)描述保留的管理员内部工具，不属于公共 MCP。

## 共同前提

先确保 Runner 配对且在线，客户端可以访问 `https://mcp.example.com/mcp`，TLS 证书有效。Server 同时支持 OAuth discovery + DCR + S256 PKCE 和 Dashboard 创建的 Bearer PAT，后者必须限制到具体设备，可以进一步限制项目和 scopes。

`/mcp` 使用无状态 Streamable HTTP，支持 MCP 2026-07-28 的 server/discover/每请求 envelope，并兼容 2025 客户端 initialize。官方 SDK 会处理协商、Accept、JSON/SSE 和协议头；原始请求不能把 SSE 响应直接当 JSON 解析。不要使用旧版 `/sse` URL。

### 历史问题：授权按钮无反应或提示 expired（v0.3.1 已修复）

以下保留为历史排错记录。v0.3.0 的授权表单直接重定向到外部回调，Chrome 可能按 `form-action 'self'` 拦截该跳转；授权请求却已被消费，第二次点击便显示 `Authorization request expired`。**修复方式是升级 Server 到 v0.3.1**：新版本先进入站内完成页，再返回已注册客户端，保留严格 CSP；按钮显示提交状态并防止重复提交。

升级后重启 Server，回到 AI 客户端重新发起 OAuth 授权，不要刷新或重复提交旧标签页。npm 部署升级 `homeagent-server` 包后重启对应服务；Runner 使用独立的 `homeagent-runner` 包，两者应升级到相同版本。Compose 部署检出 `v2.0.0` 后重新构建并启动，保留原 `.env` 和数据卷。Runner v0.3.0 不需要为 OAuth 回调修复升级；要使用 v0.4 的 Web 权限管理，则 Server 和 Runner 都应升级到 v0.4.21。

若完成页没有自动返回，点击"继续返回客户端"。已使用或过期的授权码不会被重新签发；客户端仍未连接时，从客户端新建一次授权请求。设备凭据及已完成的客户端授权不因升级被主动清空。

## ChatGPT

根据目前的 [OpenAI 官方连接文档](https://developers.openai.com/plugins/deploy/connect-chatgpt)，在 **ChatGPT Plugins** 页面使用加号 → **Add custom MCP server**，填写名称与描述，选择公共 HTTPS 连接方式，URL 为 `https://mcp.example.com/mcp`，配置 OAuth 并完成风险确认。可用性受账户和 workspace 策略影响；若你的产品界面仍使用 Apps/Connectors 名称，请在该界面寻找对应的自定义 MCP 入口，并以实际账户提供的入口为准。

OAuth 会打开 HomeAgent 登录页。确认：

1. 地址是自己的 Server。
2. 显示的客户端与 HTTPS/loopback 回调地址符合当前操作。
3. 勾选允许使用的已配对设备、该设备上的具体项目与权限。默认只勾选 read；写入需 write，终端需 execute，Git add/commit 需 git。新增项目不会自动进入这次授权，刷新令牌也不扩大范围。
4. 允许后回到 ChatGPT，刷新工具列表并在对话中启用该连接。

自托管 Server 不依赖 OpenAI 的托管隧道。如果使用 ChatGPT，返回的文件内容、命令结果会进入你选择的 AI 服务；"自托管执行系统"并不等于"AI 服务无法看到工具结果"。完全离线时使用局域网可达的本地 MCP 客户端和本地模型。

这里提供的是协议与官方接入流程；仓库自动化测试使用 MCP SDK 客户端，不宣称已替你登录真实 ChatGPT 账户完成验收。

## Claude Code

[Claude Code 官方 MCP 文档](https://code.claude.com/docs/en/mcp) 支持 HTTP 远程服务器和 OAuth：

```sh
claude mcp add --transport http homeagent https://mcp.example.com/mcp
```

在 Claude Code 的 `/mcp` 中选择该服务并认证，浏览器完成 HomeAgent 授权。只需 read 时保持默认，写入/执行需在授权页面勾选相应权限。

若使用 PAT，可使用客户端支持的 `--header`：

```sh
claude mcp add --transport http homeagent https://mcp.example.com/mcp \
  --header "Authorization: Bearer <Dashboard 创建的令牌>"
```

注意 shell 历史和客户端配置文件会保存命令中的静态令牌；生产更推荐 OAuth 或客户端自己的安全凭据管理。Claude 网页或 Desktop 的远程自定义连接器也应使用同一个 HTTPS `/mcp`，前提是账户提供远程自定义 MCP 功能；不用本地 stdio 配置冒充远程连接。

## Cursor

按照 [Cursor 官方 MCP 文档](https://cursor.com/docs/context/mcp)，在用户级 MCP 配置中添加：

```json
{
  "mcpServers": {
    "homeagent": {
      "url": "https://mcp.example.com/mcp"
    }
  }
}
```

支持 OAuth 的 Cursor 会通过元数据发起登录，完成设备与权限批准。若需要静态令牌：

```json
{
  "mcpServers": {
    "homeagent": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <Dashboard 创建的令牌>"
      }
    }
  }
}
```

把实际令牌放在用户私有配置，不要提交到项目 `.cursor/mcp.json`。Cursor 当前文档列出的远程 OAuth 回调使用固定 HTTPS 地址，本项目 DCR 会记录实际请求的 `redirect_uris` 并在授权时展示，不要求手工添加回调覆盖。

## 通用 MCP 客户端与调试

```sh
npx @modelcontextprotocol/inspector
```

在 Inspector 选择 Streamable HTTP，填写 `/mcp` URL，提供 Bearer Token 或完成 OAuth。先初始化、列出工具，再调用：

```json
{"name":"list_runners","arguments":{}}
```

从返回的绑定选择准确 Scope，再提交任务：

```json
{"name":"delegate_run","arguments":{"scope_key":"actual-device-uuid:my-app","prompt":"检查测试失败并提出修复","harness":"codex","isolated_worktree":true,"dedupe_key":"task-unique-delivery-id"}}
```

工具立即返回 `run_id`、`event_id` 和队列状态。相同参数可用同一 `dedupe_key` 重试；不要更换键重复派单。使用 `inspect_runs` 查看运行，使用 `steer_or_reply` 继续会话。审批通过 `resolve_approval`，其 `decision` 为 `approve` 或 `reject`。派单与审批需要此项目的 `write`；只读凭据只发现查询工具。详细参数见[运行时指南](RUNTIME.zh-CN.md)。
