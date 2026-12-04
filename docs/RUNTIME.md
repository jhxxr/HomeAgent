# Always-on local CLI runtime

**English** · [简体中文](RUNTIME.zh-CN.md)

The Server owns the SQLite WAL inbox, timers, session pointers, approvals and outbox. The outbound Runner starts locally installed Claude Code, Codex or Pi under the signed-in desktop user. Full vendor conversations remain with that CLI; the Server stores pointers, progress summaries and diff statistics.

See the [supplied design](ALWAYS_ON_V2_PLAN.md) and [execution plan](ALWAYS_ON_V2_EXECUTION.md). Existing historical records and administrator debugging facilities are retained. Public MCP task claims, leases, roles and fine-grained file tools are removed.

## Run from source

```sh
npm ci
npm run build
npm run init
# Configure .env, then start the Server:
npm run server
# On each development machine, use the matching Runner:
node bin/runner.mjs
```

```dotenv
HOMEAGENT_RUNTIME_ENABLED=true
HOMEAGENT_EXECUTION_MODE=local_cli
HOMEAGENT_DEFAULT_HARNESS=codex
HOMEAGENT_MAX_TURNS_PER_RUN=20
HOMEAGENT_MAX_RUNS_PER_HOUR=12
```

Install and sign into the official CLIs on each Runner machine. Discovery resolves native executables and supported npm shims without an implicit shell. Windows Job Objects and Unix process groups supervise children. Cancellation, device permission changes and disconnects stop active CLI trees.

Pi currently supports guarded reads and nightly memory proposals. A Runner-owned extension checks each read before execution; write/command tools, unmanaged extensions, MCP, context discovery and unfiltered recursive search are disabled. Use Claude or Codex for implementation and bridge follow-ups. Claude reads also pass through the Runner gate; native Glob/Grep remain disabled because directory admission alone cannot protect excluded descendants.

No Server model key is needed in local CLI mode. The provider driver remains available for explicit `legacy` mode and injected test drivers. Subscription entitlements, upstream support and billing follow the installed CLI and account rules. HomeAgent does not extract OAuth tokens or promise particular account limits.

## Projects and sessions

Pair a Runner and configure its project roots. Bind one serial scope to one exact Runner/project, for example `<device-id>:my-project`. Existing `proj:` names remain compatible. Device policy and scope write, execution and Git grants remain authoritative. Directory or permission revision changes require reconfirming the binding. A second scope cannot bypass workspace serialization. Native shell actions require `unrestricted` device command mode, scope execution and Git grants, and all device Git write/network/push flags; each action still needs approval. This prevents unrestricted scripts from bypassing a narrower Git switch. File edits and guarded reads remain available without that shell grant.

New runs default to a separate Git worktree. Continuations reuse the recorded worktree and vendor session. Switching engines retains the worktree, starts a new vendor conversation and supplies the previous summary plus `.homeagent/MEMORY.md`. Separate scopes can run concurrently. Worktrees remain available for inspection; they are not automatically discarded.

After cancellation, the next turn in that scope waits for the previous CLI tree to finish stopping and checks the current authorization again. Other scopes remain runnable. Automatic worktree creation disables repository hooks and checkout filters, so LFS files may remain pointers. Development runs launch the source MCP bridge through the installed tsx loader; installed packages use compiled JavaScript.

## Five upstream MCP tools

OAuth/PAT authentication remains required. `/mcp` exposes only asynchronous delegation:

| Tool | Arguments | Result |
| --- | --- | --- |
| `delegate_run` | `scope_key`, `prompt`, optional `harness`, `isolated_worktree`, `dedupe_key` | Durable queued run ID |
| `steer_or_reply` | `run_id`, `message`, optional `harness`, `dedupe_key` | Same-scope continuation |
| `resolve_approval` | `approval_id`, `decision: approve/reject`, optional `note` | Persisted decision and optional recovery event |
| `inspect_runs` | Optional `scope_key`, `run_id`, `limit` | Authorized pointers, events and approvals |
| `list_runners` | None | Authorized devices, aliases and discovered CLI versions |

Reads require read access; delegation and decisions require write access to the exact bound project. Explicit tool allowlists continue to narrow access. Remote Assist cannot start autonomous runs. Outcomes arrive through the dashboard/outbox rather than a long-lived chat request.

## Approval and sleep

The local bridge provides `ha_set_followup`, `ha_delegate_peer`, `ha_send_outbox` and `ha_permission_gate`. Controlled actions pass through the Runner gate; unsupported permission mechanisms fail closed.

An approval is persisted before a card is shown. For 45 seconds the CLI may wait for a human decision and continue in place. Afterwards it returns `defer`, exits and releases the serial worker. An approval within four hours enqueues a continuation with one command digest. The Runner verifies canonical tool arguments and worktree, then consumes an exact match once. Rejected, expired, altered or consumed requests cannot authorize a replay.

## Timers, memory and delivery

Follow-ups sleep without CLI/model requests and resume the same session. Schedules and signed webhooks start fresh sessions. Administrator-defined executable/argv probes return a SHA-256 fingerprint; unchanged output skips the CLI entirely. Failed probes leave the timer due for retry. Nightly memory maintenance is scheduled for 03:30 in the Server's local timezone.

Interval and Cron schedules that can repeat within an hour require a probe. Cron checks the complete minute set. New nightly defaults use local-time Cron. Follow-ups already queued when a session freezes remain pending while approval decisions and unrelated sessions can proceed.

The Runner initializes `.homeagent/MEMORY.md`, `env-gotchas.md` and `recent-alerts.md`. The index is limited to 200 lines and 25 KiB. Filesystem checks reject links and unsafe paths. Dashboard memory is a control-plane snapshot. Saving `MEMORY.md` stages it for the next run on that scope; other dashboard files remain Server notes. Runner memory is mirrored after a run. Full vendor conversations are not uploaded. Back up SQLite, Server memory and retained Runner worktrees/vendor sessions as appropriate.

The three notes synchronize with the primary worktree through plain-file snapshots, including direct CLI edits at turn completion. Conflicting edits are preserved and reported. Native tools can access these three files through the permission gate; `.ha-memory-sync.json` stays private. Ordinary Server mirrors only seed a missing index. An explicit administrator draft may replace it, and a draft saved during a run remains available for the next turn without an older result overwriting it.

Delivery needs positive acknowledgement: WeCom `errcode=0`, Telegram `ok=true`, WebPush per-subscription receipts. Failed delivery retries with backoff up to five times. Fingerprints deduplicate for 48 hours. A crash after remote acknowledgement but before local commit can still cause duplicate delivery. Routine successful timer checks stay silent.

A 32-character `HOMEAGENT_WEBHOOK_SECRET` enables `POST /hooks/runtime/<encoded-scope-key>`. HMAC input is `v1\n<unix-seconds>\n<scope-key>\n<delivery-id>\n<raw-body>`. Send `X-HomeAgent-Timestamp`, `X-HomeAgent-Delivery`, and `X-HomeAgent-Signature: sha256=<hex>`. Five-minute replay protection and durable deduplication apply. Browser administration retains login, origin and CSRF checks.

Default bounds: 20 turns/run, five chained follow-ups, 12 runs/scope/hour, four-hour approvals and a bounded timeout. Startup handles interrupted work conservatively without blindly replaying uncertain mutations. Pending events, timers, pointers and frozen approvals survive restart.

## Verification boundary

After building, run `npm run check:harnesses` to discover locally installed versions and check Claude SDK initialization, Codex thread/bridge initialization and Pi session pointers. It uses temporary CLI state, sends no model prompt and exports no credentials. It does not validate account entitlement, model inference or vendor history resume. Codex does not persist a resumable rollout for a thread that has never received a turn.

For two actual model turns, run `npm run test:harness-resume -- --live --harness codex`, replacing the harness with `claude` or `pi` as needed. Only explicit `--live` requests inference; the default and `--help` do not discover CLIs or send prompts. The script uses a temporary Git project to verify native history, session identity and worktree reuse, then emits redacted JSON. See the [external acceptance checklist](ALWAYS_ON_V2_EXTERNAL_ACCEPTANCE.md) for phone delivery, approvals and platform checks.

Automated coverage uses temporary Git repositories, local IPC, mock JSON/RPC children and real outbound WSS. Real authenticated CLI sessions, provider permissions and phone delivery require matching accounts and tools. Mock success does not claim those external integrations were exercised.
