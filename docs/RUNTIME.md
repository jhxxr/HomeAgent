# Runtime operations

[简体中文](RUNTIME.zh-CN.md)

Enable the runtime using [.env.example](../.env.example), pair a Runner and install/sign into a supported CLI under its account. In **Devices & Projects → Project Execution Settings**, bind the exact project and configure autonomous rights. Recheck and save its binding after device directories or permissions change. Local CLI execution needs no Server model API key.

**Workspaces** is the browser entry for new goals and revisions. Review the plan and acceptance conditions, choose engine/model/thinking preferences in the expandable settings, and inspect artifacts or handle decisions under the same work. Available models come from the target Runner's scoped catalog; an absent catalog offers CLI defaults without claiming discovered models. Model and thinking preferences apply to the selected engine; modules assigned another engine use its CLI defaults. Temporary discovery failures preserve selected settings and drafts. Per-work automation grants remain bounded by project permissions and exact operation approvals.

**Execution & Output** retains read-only conversation history, reported engine/model/session details, notification receipts and pending approvals, including operations outside persistent work. It offers no conversation composer. Existing records remain intact; they are not converted into works with invented plans or completion conditions. Inspect saved state after uncertain outcomes before retrying. Old `/#runtime` and `/#console-view-runtime` links redirect to Workspaces.

Manage project-wide shared memory and schedules in **Devices & Projects**. Memory is shared across that project's works; MEMORY.md is a small Server index synchronized to the Runner before execution, with supporting notes kept separately. Check nightly changes for accuracy. Review exact commands, working directories and diffs before approving operations. Manage browser notifications and view runtime limits in **Connection & Security**. Notifications and the PWA open Workspaces; old-session approvals remain accessible in Execution & Output. A delivery receipt describes the channel's result, not human attention.

The native full-access browser entry has been retired. Existing `native_full` and legacy `full` backend contracts remain for compatibility; autonomous work does not inherit native access. Native compatibility retains local Runner opt-in, exact scope/project policy checks and authenticated operator-send restrictions. Historical access labels describe the recorded turn and grant no new permissions.

Use matching Server and Runner versions. Argument schemas and bounds are in the [generated contracts](contracts.json); [MCP onboarding](CLIENTS.md) describes client access. The [external acceptance checklist](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md) separates local fixtures from real-account and phone evidence.
