# Runtime operations

[简体中文](RUNTIME.zh-CN.md)

Enable the runtime using [.env.example](../.env.example). Pair a Runner, install and sign into its CLI. Bind the project and set rights in **Devices & Projects → Project Execution Settings**. Rebind after path or permission changes. No Server model key is needed.

Planning costs one read-only run. Long chains go first; overlapping writes serialize. Scope violations block delivery, not shell access.

**Collaboration** sets work priority within a project. Batches rotate without preemption. Waiting costs no runs. Local CLI defaults: 4 concurrent runs per device, 16 per Server. See [.env.example](../.env.example) for overrides.

Handoffs focus on assigned commands and changed paths. Hints are partial, not grants or proof. Delivery rechecks all conditions.

Resume only affected modules with new evidence. For uncertain outcomes, inspect effects before confirming `expectedAttempts` and `inspected:true`. This never grants tool approval.

Optional first-revision `directDelivery` verifies one scoped file in the writer turn. Bind every other check to an exact command. No planning, peer review or adaptive routing.

Bind checks to exact commands and arguments or nonempty relative files. Otherwise inspect and accept the candidate or request changes. Optional **Recheck fixes** requires fresh read-only file evidence per blocker. Rejection pauses the writer. Closure is not final acceptance.

**Verification → Project lessons** saves revocable notes on verified final checks. Opt in per work: same project, exact file or command and arguments, first revision, three hints per first attempt. Not evidence. Expires after 90 days, source revision or rebinding. No MCP access; client routing changes stop sharing.

**Workspaces** reuses files, not evidence. Dependents, overlapping writers, reviews and checks rerun. Adaptive routing favors independence, results and load. Allowed providers may see work. Pins and resumes win.

Optional adaptive **failover** spends one spare run on another engine only before launch or after a network/quota failure on a verified unchanged read-only plan. No write retries.

**Economy** compacts same-scope auto plans and limits optional reviews and parallelism. **Collaboration** shows blockers, timing and the shared run cap across revisions (not price or tokens). Missing usage is unknown. Raising the cap may start pending tasks, not replay stalled ones.

**Execution & Output** retains read-only history, session and model details, receipts and external approvals. No composer or automatic conversion. `/#runtime` and `/#console-view-runtime` redirect to Workspaces.

Manage memory and schedules in **Devices & Projects**. Runner syncs MEMORY.md before execution; lessons stay separate. Check nightly edits, commands, directories and diffs. **Connection & Security** shows limits and notifications. Receipts do not prove human attention.

The full-access browser entry is retired. Legacy `native_full` and `full` remain; autonomous work never inherits native access. Native mode requires local opt-in, project policy and an authenticated operator. Historical labels grant nothing.

Use matching Server and Runner versions. Argument schemas and bounds are in the [generated contracts](contracts.json); [MCP onboarding](CLIENTS.md) describes client access. The [external acceptance checklist](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md) separates local fixtures from real-account and phone evidence.
