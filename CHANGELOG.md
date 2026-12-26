# Changelog

## 3.0.0 — Return to pure MCP service

- Remove the v2 event-driven runtime, local CLI harnesses (Claude Code, Codex and Pi), Workspaces/multi-agent orchestration, Agent conversations UI, WebPush/PWA, webhooks, delegation MCP tools, and the v0.4.20–v0.5.0 Kanban board, Project Memory, Agent dispatch and Calendar features.
- Restore the direct Streamable HTTP `/mcp` service exposing `list_devices` and all 45 built-in development tools (files, diffs, transactions, persistent shells, process jobs, Git and lightweight LSP), along with Runner, Web Console, Remote Assist, XAuth OIDC, OAuth 2.1/PAT, Pairing and Audit.
- Preserve foundational improvements: the complete Dashboard device and client overview (v0.5.1), console design-token / WCAG AA refresh and Runner TUI scrollable `?` help overlay, 200-line activity scrollback and diagnostics screen (v2.1.0), atomic file commit guard with `expectedSha256: null` create-if-absent semantics, Windows persistent-shell async test fix, three-layer architecture lint (`npm run lint`), clean `dist/` builds, `scripts/backup.mjs --help`, `node:24.22.1-bookworm-slim` Dockerfile, and updated dependencies (`ws@8.23.1`).
- Breaking change from v2.x: upgrade Server and Runner together; v2 runtime, local CLI harness and Workspace features are removed in favor of direct MCP tools.

## 2.5.2 — Calmer Workspaces UI and faster everyday interactions

- Group advanced creation options (automatic planning, project lessons, single-file direct delivery, independent review and correction rechecks) into a collapsible section with a live strategy summary and a two-step progress indicator, keeping the main flow focused on the goal, plan and acceptance criteria.
- Make Workspaces list cards clickable across the whole card with status badges, attention indicators, active filter feedback and a one-click filter reset.
- Surface project and revision metadata in the work header, add a direct open-in-new-tab link in the artifact bar, anchor decision, recovery and revision panels in distinct cards, support Ctrl+Enter / Cmd+Enter form submission in textareas, and allow closing the context drawer by clicking its backdrop.
- Keep the shared console navigation and existing backend contracts intact; this release does not change the Runner protocol or execution policies.

## 2.5.1 — Multi-agent planning, review and verified delivery

- Start with a goal and a read-only planning run, or provide a manual plan. Independent modules can run in parallel in isolated Git worktrees. The scheduler respects dependencies and serializes overlapping writes.
- Revise affected modules and their dependents without rebuilding unrelated work. Reused files never replace fresh verification. A single scoped file can also take the optional direct delivery path.
- Request read-only peer review and optionally require fresh file evidence for each reported blocker after a fix. Final checks match exact commands and arguments or nonempty artifacts. Checks without a binding require operator acceptance of the specific candidate in the browser.
- Set project priorities, device and Server concurrency limits, and a run budget shared across revisions. Economy mode and adaptive routing are optional. Failover can switch engines before launch or after a verified unchanged read-only planning failure, never by retrying an uncertain write.
- Track handoffs, blockers, run counts and timing in Workspaces. Operators can save and revoke project lessons from verified checks, separate from shared memory and approval decisions.
- Upgrade Server and Runner together. The Runner includes a supervised Windows Git session helper for workspace operations.
- Fix Windows acceptance tests by reading the entire workspace response and checking the accepted delivery ID before continuing. No production HTTP behavior changed.

## 2.5.0 — Unpublished

- Windows verification stopped the release before either npm package was published. Version 2.5.1 carries the features from this tag.

## 2.4.0 — Workspaces as the sole browser entry

- Remove the standalone Agent browser page. Workspaces now carry the whole browser delivery flow: new work, requirement revisions and the engine, model and thinking preferences saved with each work. Model and thinking settings stay with their preferred engine when a module pins another one, and a temporary capability-read failure keeps the current selections and drafts instead of quietly clearing them.
- Move project bindings, shared memory and schedules to **Devices & Projects**, keep read-only conversation history and pending operation approvals in **Execution & Output**, and put browser notification settings and runtime limits in **Connection & Security**. Existing conversation records stay intact and are not converted into works.
- Redirect old Agent links, WebPush destinations, the Service Worker click target and the PWA start URL to Workspaces. Retire the native full-access browser entry while keeping backend `native_full` contracts, stored records and the old session APIs; workspaces continue to run in isolated Git worktrees with operation approvals.
- Upgrade Server and Runner together. Existing works, sessions, approvals, timers and notification settings keep their stored data; no Runner protocol or execution policy changes in this release.

## 2.3.3 — Agent and Workspaces in one console

- Restore Device Overview as the default Dashboard page. Open Agent, Workspaces and management panels directly from the same navigation, without replacing the console shell or reloading the page.
- Preserve Agent conversations, workspace selections and the `/#runtime` and `/#workspaces` deep links. Workspaces still retain their saved goals, decisions and artifacts; this release does not change the Runner protocol or execution policies.

## 2.3.2 — Workspace delivery and reliable expiry boundaries

- Ship artifact-first workspaces, persistent MCP work handoffs, bounded parallel tasks in isolated Git worktrees, immutable composition and verified final delivery. Preserve requirement revisions, resumable approvals, selectable artifact locations, one-work credentials and per-work automation settings.
- Report Runner workspace membership from the permissions actually applied, including fallback projects when an expiration timer fires just before the wall-clock deadline.
- Recheck approval deadlines before releasing hot waiters and rearm early timers, so short approval TTLs and hot-to-cold transitions respect their absolute deadlines. Add deterministic regressions that advance elapsed timers independently from wall time.
- Include the reconnect-test worker restoration from 2.3.1. Upgrade Server and Runner together; Grok Bot, Muse and Dot account integrations and provider-specific conversation wakeups still require separate real-client validation.

## 2.3.1 — Workspace delivery release and reconnect verification

- Ship the new artifact-first workspaces, persistent MCP work handoffs, bounded parallel modules, immutable Git composition, final-delivery verification and resumable approvals introduced in 2.3.0.
- Restore the real worker before testing queued execution after Runner catalog replacement, while retaining the test's native-access admission checks. The test no longer waits for a worker that it intentionally disabled earlier; production permissions and dispatch rules are unchanged.
- Keep requirement revisions, one-work credentials, selectable artifact locations and per-work automation settings. Upgrade Server and Runner together; external cloud-account wakeups remain subject to separate integration and acceptance.

## 2.3.0 — Persistent workspaces, parallel delivery and an artifact-first web experience

- Make the new workspaces view the default: work summaries, directly selectable artifacts, one decision at a time, and on-demand plan, verification and history drawers. Preserve drafts, previous artifacts and deep links through refreshes and requirement changes.
- Add durable cloud-to-local work handoffs with `handoff_work`, `inspect_work`, `revise_work`, `resolve_work_decision` and `resume_work`. Retain plans, constraints, decisions and acceptance conditions across clients and restarts, with idempotent requests and credentials confined to one work.
- Execute independent modules concurrently in registered isolated Git worktrees, enforce shared budgets, compose immutable dependency outputs deterministically, and retain source provenance through bounded conflict repair. Final completion requires a combined delivery artifact and evidence from the current execution.
- Preserve exact tool approvals and frozen verification checkpoints: an approval resumes its assigned task without repeating earlier checks. Explicit per-work options allow bounded file edits and predeclared safe check aliases; arbitrary shell operations retain approval.
- Fence obsolete results, failed receipts and unanswered delivery decisions; stop unchanged failures and exhausted budgets with saved recovery conditions. Capture bounded artifact bytes through filesystem policy and serve HTML previews with an opaque-origin sandbox.
- Keep existing Agent conversations and management pages available from the management menu. Upgrade Server and Runner together for the negotiated workspace protocol. Grok Bot, Muse and Dot account integrations still require real-client validation; this release exposes authorized MCP retrieval and does not claim provider-specific automatic conversation wakeups.
- Validate with 915 local regression cases, correcting the sole fixture failure concerning the established shared notification ledger and passing its targeted real-Runner rerun. Additional focused checks cover cross-attempt evidence isolation, unresolved delivery decisions and artifact replacement during capture.

## 2.2.0 — Agent conversations, model selection and native access

- Enable Pi reads, edits, writes and Bash through the Runner permission gate; nightly memory maintenance remains read-only.
- Add scoped Runner engine/model/thinking catalogs and an off-by-default `native_full` turn mode: each authenticated browser send requires confirmation, an explicit installed engine, local Runner startup opt-in, unrestricted device/project policy and an unchanged scope binding. Native CLI tools use OS-account access without per-tool approval or CLI sandbox enforcement; automation and follow-ups never inherit it. Preserve approval-based legacy `full`, default worktrees and strict older peers; no ordinary MCP/tool grants change.
- Open the console on Device Overview by default and use the Agent view for conversations, with a session list, transcript, inline approvals and a collapsible inspector.

## 2.1.0 — Local model reporting, enforced contracts and a calmer console

- Report the model each local CLI actually ran with: the Claude, Codex and Pi adapters capture it, the session record persists it, and the dashboard timeline, session details and `inspect_runs` show it in the order engine, model, Runner session ID, worktree, branch, turns. Older peers keep working because the field rides the existing progress frame behind the `local_harness_model_v1` capability, and an unreported model renders as `尚未上报`.
- Move the runtime limits and the harness kind list into shared modules, generate the API, protocol and limit contracts from the code with `npm run contracts:check`, and fail `npm run lint` on a layer or process-execution boundary violation, an oversized instruction file or a documentation set outside its byte budget.
- Rebuild the console management views and the dashboard shell on one token, spacing, radius and focus scale: sticky table headers inside their own scrollers, aligned numeric columns, form busy and invalid states, dialogs that stay on the panel elevation, and single-column layouts down to 360px.
- Raise small console and dashboard text to WCAG AA against the tinted surfaces it actually sits on, including the connection state label, the online Runner count and their disconnected states, instead of measuring them against white.
- Give the Runner TUI a scrollable `?` help overlay, 200 lines of retained log scrollback with an unread indicator and Ctrl+Home / Ctrl+End, engine and workspace summaries, an empty idle state and a diagnostics screen; remove the unreachable help action that duplicated the overlay.
- Cache local harness discovery per process without ever caching a rejection, so one failed probe no longer breaks later turns, and keep the Runner quiet when a reconnect-time hello fails after startup already reported it.

## 2.0.3 — Windows npm harness discovery

- Discover Codex and Pi installed through Windows npm shims that rewrite `PATHEXT` inline before the Node invocation; preserve support for shims that perform the rewrite inside their Node-selection branch.
- Extract the JavaScript entry statically and probe it with Node without executing batch commands. Continue rejecting arbitrary commands, altered rewrites, environment expansion, path traversal, missing entries and ambiguous targets.
- Add complete Codex and Pi npm shim fixtures and regression coverage for PATH discovery, Node-only probes, mixed case and horizontal whitespace, and unsafe or unsupported shim boundaries.

## 2.0.2 — Windows integration test reliability

- Give Windows CLI integration tests more time to prepare isolated worktrees and synchronize project memory. Failed runs report their event, session and approval states.
- Ship the v2 runtime, including local Claude Code and Codex sessions, isolated worktrees, resumable approvals and scheduled maintenance, with the Windows compatibility fixes from 2.0.1.
- When upgrading from 0.5.x, use matching Server and Runner versions for local CLI runs. The event inbox and runtime console replace task claims, leases and the Kanban board. Existing records remain available as historical data.

## 2.0.1 — Windows release verification repair

- Accept legitimate Windows 8.3 directory aliases in runtime memory while checking canonical parents and filesystem identity and rejecting symbolic links, junctions and hard links.
- Canonicalize temporary CLI and Git worktree test paths so approval snapshots and injected failure checks use the same paths as production.
- Wait for persistent shell commands that outlast the initial observation window and validate their completed exit codes; cover asynchronous completion even on warm runners.
- Include all v2 runtime and CLI orchestration changes in a new patch release after the v2.0.0 Windows verification failure blocked packaging and publication.

## 2.0.0 — Event-driven sleeping runtime

- Drive local Claude Code and Codex through supervised JSON/RPC pipes; add read-only Pi maintenance, native session resume and cross-engine worktree handoffs.
- Add automatic isolated worktrees, authenticated local MCP bridges, 45-second hot approvals, four-hour cold resumes and one-shot command digests.
- Restrict public MCP to five delegation tools, preserve per-scope hourly run budgets and synchronize bounded project memory.

- Replace task claims, leases, multi-role dispatch and the Kanban interface with a durable scope-serialized event inbox, sessions, timers, deferred approvals and acknowledged outbox delivery. Existing records remain historical data.
- Add Anthropic/OpenAI-compatible inference and a restricted outbound Runner Claude CLI bridge; background commands retain current device permissions and exact approval snapshots.
- Add bounded filesystem memory, archive-before-compaction, memory-only nightly consolidation, SHA-256 probes and strict token/turn/follow-up limits.
- Add the three-column runtime console, signed webhook ingress, MCP event submission, opt-in encrypted WebPush/PWA, WeCom and Telegram delivery.
- Preserve outbound WSS, process-tree isolation, safe file editing, manual MCP access, pairing, OAuth/PAT and Remote Assist. This release ships the source archive and the two npm CLI packages; it does not deploy a service or publish a Docker image.

## 0.5.1 — Complete dashboard device and client overview

- Show every paired device and every authorized client on the home dashboard,
  removing the four-item limits and overflow links on both sides.
- Give devices a responsive card grid with online/offline/paused totals, platform
  and Runner version, project names, live task counts and recent audit activity.
- Generate client connections from the rendered nodes and connect the Server to
  the device fleet, preserving live activity indicators and clearing them when
  synchronization fails.
- Use more horizontal space on large displays and the full viewport in fullscreen;
  prioritize device cards on smaller screens while keeping all clients accessible.
- Preserve card focus during refreshes and update renamed projects and task counts.
- Update `ws` to 8.23.1 and refresh compatible `cross-spawn`, `hono` and
  `@hono/node-server` lockfile entries to address the production dependency audit.

## 0.5.0 — Agent dispatch and calendar integration

- Add Agent roles, directory-free PAT/OAuth authorizations and task/calendar scopes,
  with live MCP catalog filtering and explicit machine-call rejection for cloud agents.
- Add nine unified dispatch tools, exact workspace assignment checks, revision-fenced
  ownership, blocked tasks, priorities, risk gates and validated test-job evidence.
  Preserve protocol-v2 Runners, the tasks KV bucket, leases and advisory path staleness.
  Keep task/calendar scopes on the Server when relaying calls to older protocol-v2 Runners.
- Extend the Web board to five columns with Agent perspectives, directory-aware
  assignment, risk/deadline badges and selected 30-minute unblock permissions.
- Add optional Google/CalDAV busy/deadline caches and isolated task-calendar writeback,
  disabled by default, with no new dependencies. (Historical Agent dispatch documentation was removed when returning to the pure MCP service.)
- Cover cloud credentials, role/scope enforcement, compatibility aliases, review gates,
  OAuth rotation, calendar failures and a real protocol-v2 Runner dispatch workflow.

## 0.4.21 — Web project Kanban and validated drag-and-drop

- Add a Project Kanban console view with four status columns, a list view, project,
  device and client filters, file-path search, paginated history and mobile layouts.
  Create and edit tasks, add comments, and inspect delivery evidence and activity in
  a task detail drawer without leaving the board.
- Support dragging cards between valid states, with equivalent keyboard/mobile
  controls. Assignment checks current client/device/project grants; submission,
  approval, skipped review, release, rejection and reopening require the appropriate
  input or confirmation. These actions do not run commands, wake AI clients or commit Git.
- Protect administrator task mutations with session/CSRF checks, audited actions,
  explicit state transitions and optimistic task revisions. Preserve drafts on
  concurrent updates and keep browser polling/comments from renewing worker leases.
- Track advisory review staleness after confirmed built-in file mutations, expose
  bounded evidence/history totals, and distinguish client-reported evidence from
  independent verification. Preserve loaded history and form focus during refreshes.
- Add API, authorization, pagination, transition and UI-model regressions; document
  the Web workflow in English and Simplified Chinese.

## 0.4.20 — Project memory and authorized Kanban coordination

- Add six server-side Kanban tools for task creation, claiming, progress updates,
  review submission and completion, with device/project-scoped OAuth and PAT checks.
  Offline access still requires an authorized, non-revoked, non-paused device;
  claiming resolves an unambiguous device rather than recording an empty assignee.
- Renew 30-minute task leases from the assigned worker's device/project activity,
  record successful non-preview file mutations in `actualPaths`, and attach advisory
  warnings when file tools touch paths awaiting review without changing their receipts.
- Add optional local project charters and glob-matched pitfall hints to project context
  and single/batch file tools. Discover the workspace through an environment override,
  a sibling `workspace.json`, or the default local workspace directory.
- Harden memory reads against invalid project IDs, traversal, Windows path aliases,
  symlinks/junctions, hard links and malformed indexes; bound reads and preserve UTF-8
  boundaries with accurate byte-based charter truncation metadata.
- Normalize Windows and relative paths for memory matching and Kanban path tracking;
  expand the MCP catalog to 51 tools and add authorization, lease, receipt, memory
  boundary and cross-platform regression coverage.

## 0.4.19 — XAuth OIDC administrator login and sole-administrator binding

- Add optional self-hosted [XAuth](https://github.com/jhxxr/XAuth) OIDC administrator
  login (`XAUTH_ISSUER`, `XAUTH_CLIENT_ID`, `XAUTH_CLIENT_SECRET`) with `S256` PKCE,
  server-stored signed state, nonce validation, JWKS caching/rotation and `RS256` ID
  token verification, supporting XAuth-only or dual XAuth + `ADMIN_PASSWORD` sign-in.
- Automatically bind the first authenticated XAuth account (`sub`) in SQLite as the
  workspace's sole administrator and reject all subsequent XAuth accounts (`403`),
  surfacing the bound administrator identity and session auth method in the Dashboard.
- Provide aligned English and Simplified Chinese documentation across all 11 guides
  under `docs/` alongside `README.md` and `README.zh-CN.md`.

## 0.4.18 — Windows PowerShell persistent shell bootstrap

- Initialize persistent Windows PowerShell sessions with an explicit `-NonInteractive -EncodedCommand`
  read-eval loop that pins `PSModulePath` to `$PSHOME\Modules` and imports built-in
  `Microsoft.PowerShell.Management` and `Microsoft.PowerShell.Utility` modules directly
  from `$PSHOME` before reading commands, avoiding Windows CI module auto-discovery stalls
  and `Console.In` stream reader resets.
- Include the fuzzy unified diff, persistent shell session and lightweight LSP toolset
  with synchronized versions and release metadata.

## 0.4.17 — Fuzzy diffs, persistent shell sessions and lightweight LSP

- Add bounded fuzzy hunk relocation (`fuzz`) and optional horizontal whitespace
  tolerance (`ignoreWhitespace`) to `apply_unified_diff`, reporting relocated hunk
  offsets while rejecting ambiguous matches and preserving strict `fuzz: 0` mode.
- Add persistent stateful shell session tools (`start_shell`, `run_shell`,
  `list_shells`, `stop_shell`) supervised by `Processes` (Linux process groups and
  Windows Job Objects), preserving working directory and shell variables across
  commands while enforcing command allowlists and temporary grant expiration.
- Add lightweight LSP and code intelligence tools (`lsp_document_symbols`,
  `lsp_workspace_symbols`, `lsp_definition`, `lsp_references`, `lsp_hover`,
  `lsp_diagnostics`) with zero-config symbol indexing, cross-file import resolution,
  in-memory syntax/import diagnostics and optional stdio JSON-RPC 2.0 external LSP
  server queries.

## 0.4.16 — Consistent project identity and permissions

- Give newly added projects random IDs and persist per-device identity history;
  reject reuse of removed IDs so new projects cannot inherit old explicit grants.
  Preserve existing project IDs, names and permissions, including legacy grants.
- Separate saved project identity and client authorization from Runner availability.
  Keep explicit selections for temporarily hidden, pending, failed or removed projects
  when editing other permissions, without making unavailable projects accessible.
- Fence temporary-policy expiration inside the serialized permission queue so an old
  expiration cannot clear a newer applied policy or overwrite its application status.
- Allow an optional project name during pairing, derive unnamed projects from their
  directory, and show an empty project list instead of inserting a Workspace placeholder.
- Record multi-project Assist termination as a session-level audit event.
- Add project identity, grant retention, pairing-name and deterministic expiry-race
  regressions; verify the changed Dashboard and MCP access in an isolated live setup.

## 0.4.15 — Remote Assist release verification

- Fix a cross-platform test race by waiting for the Server's disconnect cleanup
  transition, rather than assuming the client's WebSocket close event completes it.
  Keep immediate session revocation, late-approval rejection and reconnect refusal covered.
- Include the multi-project Remote Assist functionality from the unpublished 0.4.14
  release attempt: one-time invitations, ready-to-copy `homeagent assist` commands,
  mandatory local consent for 1–16 projects, independent per-project permissions,
  a shared deadline and local stopping of all session tasks.
- Preserve legacy single-project compatibility, client credentials and local consent
  boundaries. Project directories still require manual entry; directory pickers are not included.

## 0.4.14 — Multi-project Remote Assist

- Add one-time assistance invitations bound to an existing OAuth/PAT authorization.
- Show a ready-to-copy `homeagent assist` command containing the Server address
  after invitation creation, while preserving mandatory local approval.
- Require local project, scope, program and duration consent; independently fence
  requests and stop hosted jobs on expiry, revocation or disconnect, without fallback.
- Preserve ordinary pairing and MCP protocol compatibility; prevent administrator
  job impersonation and other client grants from bypassing assistance consent.
- Support 1–16 locally selected Assist projects with independent scopes and program
  allowlists, immutable session membership and a shared deadline starting at final approval.
- Reject overlapping roots and programs inside any shared root; derive discovery and
  dispatch permissions per project without changing existing client credentials.
- Preserve legacy single-project Assist routes while versioning the multi-project
  handshake; new Runners explicitly reject unsupported Servers instead of downgrading.
- Add CLI/TUI joining, Dashboard invitations and lifecycle visibility, local bounded
  audit metadata, and consent/handshake/revocation regression tests.
- Confirm Windows supervisor closure when concurrent process-tree stops race a
  nonzero taskkill result; retain failed cleanup status when closure is unconfirmed.
- Project directories are entered manually in this release; disk/directory pickers
  are not included.

## 0.4.13 — Clear program permissions

- Expose an explicit “Allow all programs” control in both device projects and
  client permissions; hide the program list when unrestricted execution is selected.
- Align MCP device discovery with the effective client permissions used by the
  Runner, and explain whether execution or path restrictions come from the
  project configuration or the client authorization.
- Verify live permission changes and external interpreter execution from working
  directories outside the project without rotating client credentials.
- Include the HomeAgent icon in MCP server metadata.

## 0.4.12 — Full-screen interactive Runner

- Make `homeagent` the everyday entry point: detect local login automatically,
  show a full-screen welcome page before login, guide Server and device setup,
  and connect immediately after browser approval.
- Add interactive settings for device names, process concurrency, output and
  history limits, configuration selection, Server switching, autostart and
  local logout. Confirm changes that replace credentials or restart execution.
- Replace the startup card with a responsive full-screen interface, including
  recent activity, connection state and reconnect countdown. Restore the shell,
  cursor, input and mouse modes on exit.
- Support mouse clicks, wheel navigation and Unicode-aware input positioning.
  Shade clickable controls on hover, use stronger feedback while pressed, and
  provide a mouse toggle for terminal text selection and copying.
- Separate keyboard, mouse and bracketed-paste input so terminal reports and
  pasted text cannot accidentally trigger shortcuts or submit forms.
- Cancel browser pairing without retaining the state lock, preserve existing
  credentials on cancellation, and isolate credentials when switching Servers.
  Keep scripts and services compatible, explicitly using `--plain` for autostart.
- Update Dashboard onboarding and bilingual installation documentation to use
  the single-command flow; add interaction, terminal input and settings tests.

## 0.4.11 — Updated live terminal preview

- Refresh the Chinese and English README terminal screenshot from the latest
  Runner build, showing the detailed brand icon, live connection status and
  applied project permissions in an isolated demo environment.

## 0.4.10 — Faithful terminal branding

- Reproduce the original Runner icon with a detailed, transparent terminal
  silhouette: preserve the thick rounded frame, raised connector, prompt and
  orange sparkle. Use quadrant glyphs at two sizes for wide terminals and
  refresh the README terminal screenshot.

## 0.4.9 — Version visibility and adaptive Runner TUI

- Refine the Runner startup card into a compact side-by-side icon and details
  layout on wide terminals, with stacked and borderless layouts for narrow
  terminals. Respect custom widths and Unicode grapheme widths; bound the live
  status line to avoid wrapping and strip terminal controls from displayed data.
- Update reconnect countdowns and restore the cursor when the Agent stops itself;
  keep redirected output plain even when `HOMEAGENT_TUI=1` is set.
- Compare prerelease version identifiers in semantic order and accept build
  metadata when reporting Server/Runner version differences.

- Add an interactive startup card for `homeagent run`: the app icon rendered in
  truecolor half blocks, version, device, Server, configuration location and
  runtime details, plus a live status line for connecting, connected, reconnect
  and stopped states. Piped output, services and `--plain` keep the single-line
  version log, and `NO_COLOR`/`HOMEAGENT_TUI` control the presentation.
- Print the exact Server and Runner version, Node version and platform when a
  CLI starts; `homeagent check-config` now reports the same runtime details.
- Show the Server version in the Dashboard header, footer, login page and a new
  Settings → 版本信息 table that lists every paired Runner with its reported
  version, runtime and a match/upgrade hint.
- Flag Runner versions that differ from the Server in the device cards and the
  overview permission reminders, and expose `version`, `runnerProtocol` and
  runtime details from `/api/state` and `/health`.
- Add version consistency tests across `package.json`, the lockfile, the runtime
  constant, the CLIs and the Dashboard.

## 0.4.8 — Compact live topology on mobile

- Restore the client → MCP Server → Runner layout on portrait screens, keeping
  the central activity ring, animated call paths and node highlighting visible.
- Simplify mobile node labels while retaining touch-sized targets and direct
  access to complete device and client permission settings.
- Center column titles and management actions, contain status text and scale
  the activity ring to avoid text overlap on narrow screens.
- Refresh the mobile README screenshot and verify layout boundaries at 320,
  390 and 430 pixels alongside the existing management workflows.

## 0.4.7 — Interactive control plane and mobile overview

- Add an interactive client → MCP Server → Runner topology with live audit
  activity, job output shortcuts and direct access to device and client permissions.
- Preserve all six workspace views, search, filters, native confirmations,
  temporary permissions, token management and session controls from v0.4.6.
- Use the project icon consistently, a segmented status bar and a readable
  vertical mobile layout with responsive audit charts and reduced-motion support.
- Derive overview statistics from the bounded Server snapshot and clearly
  distinguish live jobs, unconfirmed observations and synchronization failures.
- Refresh the bilingual README screenshots from an isolated browser demo;
  verify desktop/mobile workflows and include all console assets in package checks.

## 0.4.6 — Web workspace redesign and interaction improvements

- Rebuild the Web Dashboard as a responsive workspace with separate overview,
  device, job, client access, audit and session views.
- Add device search, state filters, human-readable task status and in-page
  confirmations with keyboard focus restoration.
- Preserve project selections, filters and task output during background refresh;
  retain the last available data when a connection fails.
- Clarify project permissions, selection counts and temporary-access duration in
  the permission editors.
- Refresh login and OAuth consent screens, add password visibility controls and
  inline feedback, and synchronize selected devices with available projects.
- Update the Dashboard screenshots and verify the packaged login script.

## 0.4.5 — Project identity, documentation and OAuth UI

- Introduce the blue terminal and orange agent icon across the Dashboard header,
  browser favicon, touch icon and project documentation.
- Refresh the Chinese and English READMEs with a centered project identity,
  package and CI badges, feature overview, architecture diagram and real
  Dashboard, permission-editor and task-output screenshots.
- Refresh OAuth authorization and result screens with grouped permissions,
  clearer project selection and a live authorization summary.
- Remove a stray CSS separator so the consent-page header style applies.
- Include README image assets in both npm packages, and explicitly allow only
  reviewed PNG assets in source release checks with format and size limits.

## 0.4.4 — Runner package publishing and dependency updates

- Publish the Runner as `homeagent-runner`, retaining the `homeagent` command.
  The npm package named `homeagent` belongs to another maintainer; install
  `homeagent-runner` to use this project's Runner.
- Update release validation, package installation checks and installation
  documentation for the available Runner package name.
- Upgrade Docker images to Node.js 26.12.1 and development dependencies to
  TypeScript 7.0.2 and Node.js 26 type definitions.
- Update the pinned GitHub Actions used for checkout, Node.js and Python setup,
  and release artifact upload and download.

## 0.4.3 — Split Server and Runner npm packages

- Publish the Web Dashboard and relay as `homeagent-server`.
- Publish the outbound Runner as the simplified `homeagent` package and
  command.
- Update npm packaging, release verification, Docker packaging and deployment
  documentation for the two-package distribution.

## 0.4.2 — Server-owned Runner configuration and Web permission UX

- Add `homeagent run` and automatic configuration discovery, remembering custom
  locations after successful login or startup.
- Store project paths for new devices on the Server, with an optional initial
  project in browser approval and no project paths in the generated local config.
- Allow a Runner to connect with no local projects; keep project access disabled
  until a Web policy applies and report effective directories in the terminal.
- Remove local project policies, root environment overrides, current-directory
  configuration fallback, the template initializer and manual pairing command.
- Require Runner protocol 2 with a Server policy on every connection. Disconnects
  and policy failures revoke all project access; no local baseline is restored.
- Manage command aliases and environment profiles in the Web permission editor,
  and recover interrupted edits only after Server projects are authorized.

## 0.4.1 — Interactive Runner login and Dashboard refresh

### Runner login and Dashboard

- Add interactive Runner login with automatic private configuration creation,
  short-lived browser approval links and a fallback one-time pairing code.
- Refresh the Dashboard with a responsive monochrome layout, section navigation,
  clearer status cards and more consistent controls.

## 0.4.0 — Web-managed device and client permissions

### Permissions and control plane

- Add Dashboard editors for device capability limits and existing PAT/OAuth
  authorization grants; credentials do not need to be copied again.
- Add device-wide file access and unrestricted executable modes as separate
  explicit grants. The Runner still protects its configuration and private
  state from built-in file tools.
- Add temporary device and client permissions with expiry, revision checks,
  automatic task cancellation and restoration of the previous policy.
- Add per-tool authorization filtering and live `tools/list` updates.
- Reject stale or incompatible Runner connections when a stored remote device
  policy cannot be safely applied; provide a local-policy recovery path.
- Persist permission changes, expiry and application failures in the existing
  audit and Dashboard state.

### Git and packaging

- Add controlled `git_fetch`, fast-forward-only `git_pull` and separately
  enabled `git_push` for configured HTTPS/SSH remotes, including nested
  repositories.
- Add permission protocol negotiation, Runner acknowledgements and safe
  cancellation of in-flight calls and managed jobs during policy changes.
- Expand npm packaging and installation checks for the permission Dashboard
  asset.

## 0.3.1 — OAuth consent callback fix

- Fix browser authorization appearing unresponsive when the form's redirect to
  an external client callback is blocked by `form-action 'self'`.
- Complete the form navigation on the Server, then return to the registered
  callback through a same-origin completion page with a manual link fallback.
- Show submission progress and prevent double clicks while preserving the
  submitted allow/deny decision.
- Make identical consent retries return the same completion receipt for the
  same browser session, without issuing additional authorization codes.
  Callback URLs are encrypted at rest; codes remain short-lived and single-use.
- Preserve selections on validation errors, display actionable expiration
  messages and recheck client revocation before granting access.
- Expand Chinese/English deployment instructions for npm, Compose, HTTPS,
  Runner pairing and native Server service management.

## 0.3.0 — Initial public release

### Remote MCP

- Self-hosted relay with authenticated outbound WebSocket runners.
- Official MCP SDK serving both 2026-07-28 and legacy 2025 HTTP clients.
- Single-admin Dashboard, device pairing/revocation, OAuth with PKCE and scoped
  personal tokens.
- Project authorization, local policy, bounded outputs and tool audit records.

### Development workflow

- 32 MCP tools for project context, file/search/edit, commands, jobs and Git.
- Line-based batch reads, strict unified diffs and journaled multi-file edits.
- Local command aliases/environment profiles and short-command responses.
- Waitable jobs, idempotent starts, bounded prefix and rolling-tail logs.
- Selected-file commits that preserve unrelated staged entries; explicit linked
  worktree configuration.
- Project handoff notes and Runner job reconciliation.

### Deployment and validation

- Docker Compose, Caddy/Nginx examples and optional Cloudflare Tunnel.
- Linux user service and Windows login-task installers.
- Linux/Windows integration tests and reproducible Node/Python coding scenarios.
- Public npm packaging with `homeagent`, `homeagent-runner` and
  `homeagent-server` commands, safe configuration initialization and isolated
  installation checks.
- Version-tag automation for verified npm tarballs and GitHub Release assets,
  token-based npm authentication and optional OIDC trusted publishing.

This is an early self-hosted release. PTY/persistent shells, a detached supervisor,
automatic worktree registration, preview tunnels and a complete workflow-session
subsystem are not implemented. See [the workflow limits](docs/DEVELOPMENT_WORKFLOW.md)
and [validation record](docs/VALIDATION.md).
