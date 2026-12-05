# 发布准备

[English](OPEN_SOURCE.md)

依次运行 `npm ci`、`npm run verify`、`npm run notices:check`、`npm audit --omit=dev --audit-level=high`。用 `npm run release:npm` 生成本地包，再用 `npm run test:package` 验证隔离安装。审阅并提交干净版本后，`npm run release:source` 生成源码归档及清单。文件列表、版本和归档完整性由脚本检查。

仍需人工审阅实际文件是否包含私密材料，以及是否有权再分发。模式检查不能证明不存在所有类型的秘密。引入代码时保留上游许可和声明，项目原创代码使用 [MIT 许可证](../LICENSE)。

发布、打标签和部署是独立的操作者决策。自动化定义见 [.github/workflows/release.yml](../.github/workflows/release.yml)。限制触发权限，通过托管平台的秘密或可信发布者设施配置凭据，并核对当时的账号政策。不要通过移动已发布版本标签修复发布；结果不确定时先检查再重试。
