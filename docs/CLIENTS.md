# Connect an MCP client

[简体中文](CLIENTS.zh-CN.md)

Use your Server's stable HTTPS `/mcp` address with a client that supports remote Streamable HTTP. Complete OAuth in the browser, checking the Server origin, client identity, redirect destination and selected projects before allowing access. Client menus and account eligibility change; follow that client's current remote-MCP onboarding.

If OAuth is unavailable, create a narrowly scoped PAT in the Dashboard and place it in the client's private credential storage as a Bearer token. Keep it out of shared project configuration, shell history and screenshots. Returned content is sent to the model service you choose.

Discover available machines with `list_runners`, then submit a task with `delegate_run`. Inspect the accepted run with `inspect_runs`; continue or answer with `steer_or_reply`, and decide shown actions with `resolve_approval`. Use stable delivery identifiers after an uncertain submission. An accepted queue receipt does not mean the task has finished.

[Generated arguments and scopes](contracts.json) · [Runtime operations](RUNTIME.md)

For connection problems, first check the public origin, certificate, Runner status and current grant. Start a fresh OAuth request after an expired or consumed authorization attempt. Protocol fixture success does not establish compatibility with a particular account or client build.
