# Remote Assist status

[简体中文](REMOTE_ASSIST.zh-CN.md)

Remote Assist is retained as an internal consent workflow. It has no tools on the current public MCP delegation endpoint. Old examples that ask a public client to invoke low-level Assist tools were removed because they misrepresented that boundary.

Use the Dashboard and the Runner's locally reviewed consent flow where an internal integration supports it. Grant only the intended project and inspect the requested action. Local consent cannot establish that a remote party is trustworthy.

[Public delegation](CLIENTS.md) · [Generated public and internal contracts](contracts.json) · [Internal consent coverage](../tests/assist-consent.test.ts)
