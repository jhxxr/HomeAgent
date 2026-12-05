# 工具参考

[English](TOOLS.md)

[生成契约](contracts.json)包含公共 MCP 定义、参数模式、权限分类及保留的 Runner 内部接口。`npm run contracts:check` 检查其与代码一致；修改接口时应修改源模式。

接入请使用[公共客户端流程](CLIENTS.zh-CN.md)。底层 Runner 工具属于内部接口，不能据此推断公共 MCP 可用性。实际可发现和调用的能力取决于调用者当前的授权。
