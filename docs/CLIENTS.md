# Connect an MCP client

[简体中文](CLIENTS.zh-CN.md)

Use your Server's stable HTTPS `/mcp` address with a client that supports remote Streamable HTTP. Complete OAuth in the browser, checking the Server origin, client identity, redirect destination and selected projects before allowing access. Client menus and account eligibility change; follow that client's current remote-MCP onboarding.

If OAuth is unavailable, create a narrowly scoped PAT in the Dashboard and place it in the client's private credential storage as a Bearer token. Keep it out of shared project configuration, shell history and screenshots. Returned content is sent to the model service you choose.

Use `list_runners`, then `handoff_work` with `scopeKey`, stable `requestKey`, `goal` and `planning: {}` for read-only planning. Set `planning.reviewHarness` for combined review or `preferences.routing: "adaptive"` for automatic engine selection. Manual plans specify title, plan, tasks and conditions instead of `planning`. Open `/?work=<id>#workspaces` with `work.id`.

`preferences.economy: true` compacts plans. `maxRuns` spans revisions; inspect `work.runBudget`. Adaptive `preferences.failover: true` allows one safe switch per eligible module within budget.

Pin `reviewHarness` for read-only review. `preferences.recheckFixes: true` gates consumers on file proof for each blocker after correction. Inspect `work.reviewQuality`, `executionDependencies` and `handoff`. Bind exact `command` and args or `verification: "artifact"` plus `artifactPath` (nonempty only). Unbound checks require evidence and browser acceptance, never an MCP decision.

Use `inspect_work`, then `revise_work` with `expectedRevision`. For published scoped work, select `affectedTaskIds` from `incrementalCandidates` to skip planning; final checks still run. `resolve_work_decision` answers product questions, not approvals. `resume_work` needs new evidence or a changed repair approach. Retry uncertain requests with the original key and body; reread after a revision conflict.

A work credential can be created through authenticated `POST /api/workspaces/:id/access-token`; it grants access only to that work and cannot invoke general project delegation. Keep its returned token in the next client's private credential storage. Broad project credentials continue to see their authorized project works.

Completion requires final combined artifacts and matching verification evidence. Acceptance, execution, artifact availability and retrieval acknowledgement are distinct; `inspect_work` with `acknowledgeRevision` records retrieval explicitly. Automatic file edits and configured safe verification commands require saved per-work opt-in and current project grants; other operations retain their approval gate. Specific client push/wake support requires separate integration and account testing.

Existing single-run tools remain available: `delegate_run`, `inspect_runs`, `steer_or_reply` and `resolve_approval`. A queue receipt does not mean the work has finished.

[Generated arguments and scopes](contracts.json) · [Runtime operations](RUNTIME.md)

For connection problems, first check the public origin, certificate, Runner status and current grant. Start a fresh OAuth request after an expired or consumed authorization attempt. Protocol fixture success does not establish compatibility with a particular account or client build.
