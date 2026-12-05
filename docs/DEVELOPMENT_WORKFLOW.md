# Internal development workflow

[简体中文](DEVELOPMENT_WORKFLOW.zh-CN.md)

Public clients use [delegation](CLIENTS.md). Retained low-level Runner tools are internal interfaces. Their schemas, limits and scope classifications are [generated from code](contracts.json); behavior is exercised by [development fixtures](../tests/development.test.ts) and [the coding workflow](../tests/coding-workflow.test.ts).

Review the actual diff and selected paths before committing. If an edit, command or commit has an uncertain outcome, inspect its receipt and state before retrying. Journal recovery preserves conflicts for operator inspection; it is not filesystem snapshot isolation or a power-loss transaction guarantee.

See [contribution checks](../CONTRIBUTING.md) for development entry points. Fixture success does not measure an AI's coding quality or establish acceptance with a real external client.
