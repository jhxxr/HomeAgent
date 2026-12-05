# Tool reference

[简体中文](TOOLS.zh-CN.md)

The [generated contracts](contracts.json) contain public MCP definitions, argument schemas, required scopes and retained Runner internals. Regeneration is checked by `npm run contracts:check`; edit the source schema when changing an interface.

Connect through [the public client workflow](CLIENTS.md). Retained low-level Runner tools are internal APIs and do not imply public MCP availability. The caller's current grants determine what it can discover or invoke.
