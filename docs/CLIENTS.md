# Connect an MCP client

[简体中文](CLIENTS.zh-CN.md)

Use your Server's stable HTTPS `/mcp` address with a client that supports remote Streamable HTTP. Complete OAuth in the browser, checking the Server origin, client identity, redirect destination and selected projects before allowing access. Client menus and account eligibility change; follow that client's current remote-MCP onboarding.

If OAuth is unavailable, create a narrowly scoped PAT in the Dashboard and place it in the client's private credential storage as a Bearer token. Keep it out of shared project configuration, shell history and screenshots. Returned content is sent to the model service you choose.

Discover authorized machines and projects with `list_runners`. For a complete plan, call `handoff_work` with a stable `requestKey`, goal, plan, constraints, saved decisions, modules and acceptance conditions. Save the returned `work.id`; the browser opens that work at `/?work=<id>#workspaces`. Closing the client does not discard queued work.

Use `inspect_work` to retrieve the plan, current requirements, artifacts, evidence and unresolved decisions. Another authorized assistant can inspect the same ID and call `revise_work` with the current `expectedRevision` to continue it. `resolve_work_decision` answers a product question; it does not approve a tool. `resume_work` requires new evidence or a changed repair approach for stalled modules. Retry an uncertain mutation with the same request key and unchanged body; on a revision conflict, read the new requirements first.

A work credential can be created through authenticated `POST /api/workspaces/:id/access-token`; it grants access only to that work and cannot invoke general project delegation. Keep its returned token in the next client's private credential storage. Broad project credentials continue to see their authorized project works.

Completion requires final combined artifacts and matching verification evidence. Acceptance, execution, artifact availability and retrieval acknowledgement are distinct; `inspect_work` with `acknowledgeRevision` records retrieval explicitly. Automatic file edits and configured safe verification commands require saved per-work opt-in and current project grants; other operations retain their approval gate. Specific client push/wake support requires separate integration and account testing.

Existing single-run tools remain available: `delegate_run`, `inspect_runs`, `steer_or_reply` and `resolve_approval`. A queue receipt does not mean the work has finished.

[Generated arguments and scopes](contracts.json) · [Runtime operations](RUNTIME.md)

For connection problems, first check the public origin, certificate, Runner status and current grant. Start a fresh OAuth request after an expired or consumed authorization attempt. Protocol fixture success does not establish compatibility with a particular account or client build.
