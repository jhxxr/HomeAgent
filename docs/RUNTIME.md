# Runtime operations

[简体中文](RUNTIME.zh-CN.md)

Enable the runtime deliberately using the settings in [.env.example](../.env.example). Pair a Runner, configure the exact project and choose a locally installed, signed-in CLI. The Agent composer offers scoped engine/model/thinking choices and Read-only, Approval mode (default), or Full access (`native_full`). New sessions independently default to an isolated worktree; changing access never moves a continued session's cwd. Legacy `full` still means project-root execution with approvals and appears as `项目目录（审批）` in history.

Native full access is off by default. A trusted ordinary Runner must be started locally with `HOMEAGENT_RUNNER_NATIVE_FULL_ACCESS=1`; there is no API switch. Each native send requires an authenticated browser operator's confirmation and explicit installed engine. Scope grants must allow write, execution and Git with no `worktreeOnly`; the project must allow writes, device filesystem scope, unrestricted commands and all Git grants. Server and Runner recheck current policy, capabilities and the unchanged binding before dispatch. Native CLI mode removes per-tool approval and CLI sandbox enforcement: the process has the OS account's access, and HomeAgent path filters do not constrain its built-in tools. It is not an OS sandbox and grants no additional MCP/connectors. Timers, webhooks, maintenance, approval replay, handoffs and ordinary continuations never inherit native access.

Use matching versions. `/api/runtime/state` adds per-scope `scopeEngines` catalogs and native eligibility/reasons; unavailable catalogs mean CLI default/continue, not discovered models. Strict older Runners receive no new turn-setting fields; explicit unsupported model/thinking selections fail, native is unavailable, and legacy Pi stays read-only.

In the Dashboard, select the intended scope and submit an event. Inspect its event and session before continuing. The console and `inspect_runs` results show the model the local CLI reported for the session. The console shows “not reported” when the engine does not disclose one. Review the shown action when approving a request; after a timeout or reconnect, inspect the saved run rather than submitting a duplicate. A timer wake and a user's continuation have different session purposes; choose the operation that matches the intended conversation.

Maintain shared memory as a small index with supporting notes. Review proposed nightly changes for accuracy. A successful notification delivery receipt is evidence about the channel, not about human attention.

The [generated contracts](contracts.json) contain argument schemas and bounds. [MCP onboarding](CLIENTS.md) describes client access. The [external acceptance checklist](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md) separates local fixtures from real-account and phone evidence.
