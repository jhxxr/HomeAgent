# Runtime operations

[简体中文](RUNTIME.zh-CN.md)

Enable the runtime deliberately using the settings in [.env.example](../.env.example). Pair a Runner, configure the exact project and choose a locally installed CLI. Keep the CLI signed in under the Runner account. Pi's current adapter is read-only; use the harness checks and actual CLI acceptance before relying on another engine's capabilities.

In the Dashboard, select the intended scope and submit an event. Inspect its event and session before continuing. The console and `inspect_runs` results show the model the local CLI reported for the session. The console shows “not reported” when the engine does not disclose one. Review the shown action when approving a request; after a timeout or reconnect, inspect the saved run rather than submitting a duplicate. A timer wake and a user's continuation have different session purposes; choose the operation that matches the intended conversation.

Maintain shared memory as a small index with supporting notes. Review proposed nightly changes for accuracy. A successful notification delivery receipt is evidence about the channel, not about human attention.

The [generated contracts](contracts.json) contain argument schemas and bounds. [MCP onboarding](CLIENTS.md) describes client access. The [external acceptance checklist](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md) separates local fixtures from real-account and phone evidence.
