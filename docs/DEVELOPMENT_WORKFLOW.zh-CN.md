# 内部开发流程

[English](DEVELOPMENT_WORKFLOW.md)

公共客户端使用[任务委派](CLIENTS.zh-CN.md)。底层 Runner 工具是内部接口，其模式、限制和权限分类[由代码生成](contracts.json)；行为由[开发测试](../tests/development.test.ts)及[编程流程测试](../tests/coding-workflow.test.ts)验证。

提交前检查实际差异和选定路径。编辑、命令或提交结果不确定时，先检查回执和状态再重试。日志恢复会保留冲突供操作者检查，不提供文件系统快照隔离或断电事务保证。

开发入口见[贡献说明](../CONTRIBUTING.md)。固定测试成功不衡量 AI 编程质量，也不代表真实外部客户端已验收。
