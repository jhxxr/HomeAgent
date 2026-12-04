# HomeAgent v2 event runtime implementation

Historical implementation notes for the earlier Server-driven runtime. The current local CLI architecture and validation are documented in [ALWAYS_ON_V2_EXECUTION.md](ALWAYS_ON_V2_EXECUTION.md) and [RUNTIME.md](RUNTIME.md).

The supplied `homeagent_v2_0_mcp.html` is the implementation brief. The Server owns execution; MCP remains a manual file/debugging and event-submission entry. The outbound Runner, its permission intersection, process isolation and hash-fenced editor remain the execution boundary.

## Work plan and ownership

1. Persistence and primitives: `src/runtime/store.ts`, `config.ts`, `timers.ts`, `outbox.ts`, SQL schema and primitive tests.
2. Run lifecycle and security: `src/runtime/scope-worker.ts`, `defer-hook.ts`, `credential-proxy.ts` and worker/security tests.
3. Model and memory: `src/runtime/llm-driver.ts`, `memory-store.ts` and driver/memory tests.
4. Runner additions: probe and restricted Claude CLI bridge, Runner/protocol changes and their tests.
5. Console: replace Kanban navigation with approvals, event/session timeline and memory/timer inspectors; remove role controls.
6. Integration (parent): Server lifecycle/routes, MCP event entry, removal of task leases and dispatch, configuration/docs/package updates and end-to-end validation.

All agents share the workspace and have exclusive file ownership. Shared contracts are in `src/runtime/types.ts`; integration edits are made by the parent. No publishing or production deployment is part of this change.

## Required behavior

- SQLite WAL inbox deduplicates `(source,dedupe_key)` and persists before acknowledgement. Scopes run serially; separate scopes may run concurrently. Interrupted work is recovered conservatively without blindly repeating uncertain mutations.
- Replies, follow-ups and approval decisions retain their session. Webhooks and schedules create fresh sessions.
- The only autonomous orchestration tools are `set_followup`, `memory_read`, `memory_write`, `send_outbox`; local Runner tools remain available through its existing safety checks.
- Follow-ups sleep with no model requests. Schedules compare Runner SHA-256 probes before invoking the model.
- `MEMORY.md` is bounded to 200 lines and 25 KiB. Archive messages before compaction. Nightly dreaming is an explicit timer event.
- Risky tools persist the exact pending tool call and message stack. Approval expiry defaults to four hours and cannot exceed twelve; decisions are scope/session-bound and consumed once. Waiting for approval does not retain a running worker.
- Outbox delivery needs a positive downstream acknowledgement, retries with backoff, and deduplicates recent notifications for 48 hours. Routine successful checks remain silent.
- Defaults: 16 model turns/run, five chained follow-ups, 250,000 tokens/scope/hour, bounded run timeout. Enforce limits at runtime, not only in prompts.
- Credentials stay outside model context; proxy destinations and headers are administrator-controlled and redirect-safe.
- Remove public task/claim/update/review endpoints, lease sweeps, task-role controls and Kanban UI. Keep existing database contents as inert historical data rather than deleting user records.

## Integration contracts

`RuntimeStore` takes the existing `DatabaseSync`; it does not close the parent Store. Public records use camelCase, SQL columns use snake_case. Scope bindings identify an exact device/project and narrow autonomous writes, execution and Git capabilities. Existing device permissions remain authoritative.

`LlmDriver.generate(DriverRequest)` uses provider-neutral messages and tool calls from `types.ts`. CLI mode is reasoning-only (`--tools ''`); all returned tool calls are parsed and executed by the Server through normal Runner permissions and approval hooks.

The browser API lives under `/api/runtime`: `state`, `scopes`, `events`, `sessions/:id`, `approvals/:id/resolve`, `timers`, `timers/:id`, `memory`, `outbox`. Existing browser session, CSRF and origin protections apply. External events use `/hooks/runtime/:scopeKey` with HMAC SHA-256, timestamp replay protection and explicit delivery IDs.

The console state response contains `{enabled,configured,scopes,events,sessions,approvals,timers,outbox,limits,serverTime}`. POST scopes accepts `{scopeKey,deviceId,projectId,enabled,allowWrites,allowExecution,allowGit,worktreeOnly}`. POST events accepts `{scopeKey,text,dedupeKey?,sessionId?}`. POST approval resolve accepts `{decision:'approved'|'rejected'}`. GET memory accepts `scopeKey` and optional `path`; POST memory accepts `{scopeKey,path,content}`. POST timers accepts `{scopeKey,prompt,intervalSec?,cronExpr?,nextRunAt?,precheck?}`; POST timer ID accepts `{enabled}` and DELETE removes it.

## Verification

Run strict TypeScript, focused tests for persistence, serialization, exact approval resume/expiry, probes, memory traversal/limits, provider tool serialization and browser API authorization, then the complete maintained suite and packaging checks. Replace tests for deliberately removed public behavior with v2 regression tests.

## Integration decisions

- This release is tagged `v2.0.0` on `main` and ships the source archive plus the two npm packages; no production deployment is included.
- Persistent tables use a `runtime_` prefix alongside legacy records. Scope rows anchor the directory hash and device permission revision; administrators must reconfirm after either changes.
- Seven parallel tasks covered the five implementation areas, encrypted PWA delivery and an independent integration review. The parent integrated their changes and added real outbound WSS tests.
- Webhook HMAC v1 covers the timestamp, canonical scope key, delivery ID and raw body. Sign `"v1\n" + timestamp + "\n" + scopeKey + "\n" + deliveryId + "\n" + rawBody` so a captured request cannot be retargeted.
- Unavailable/paused device scopes retain pending events. Runner failure events persist in the Runner job database and retry until the Server acknowledges durable admission or explicitly ignores an inapplicable event.
- Unattended tests need an administrator-defined fixed command alias, no extra argv/environment, and a verified linked worktree. The alias allowlist is empty by default; arbitrary commands remain deferred.
- Nightly maintenance archives the previous day's completed sessions and offers only memory tools. CredentialProxy is a tested embedding API; existing local Git/SSH credential management is not silently replaced.
- WebPush uses a pinned `web-push` release with complete reviewed licensing. The omitted `http_ece` tarball license is vendored from its exact npm Git commit and hash-checked by the notice generator.
