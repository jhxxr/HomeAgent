import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { nextCronRun } from './timers.js';
import { DEFERRED_APPROVAL_TTL_MS as MAX_APPROVAL_TTL_MS } from '../shared/runtime-limits.js';
import type { DeferredCall, OutboxItem, RuntimeEvent, RuntimeSession, RuntimeSessionHarnessMetadata, RuntimeTimer, ScopeBinding } from './types.js';

export const OUTBOX_DEDUPE_MS = 48 * 60 * 60 * 1000;
export const OUTBOX_MAX_ATTEMPTS = 5;

/** Queue policies see only eligible events. The final claim repeats these
 * checks in the same write transaction, before reserving any allowance. */
export const claimableEvent = `e.scope_key=? AND e.status='pending'
  AND (?=0 OR e.source='approval' OR NOT EXISTS (SELECT 1 FROM runtime_sessions s
    WHERE s.id=e.session_id AND s.scope_key=e.scope_key AND s.status='waiting_approval'))
  AND NOT EXISTS (SELECT 1 FROM runtime_events busy WHERE busy.session_id=e.session_id AND busy.status='running')`;
export type EventOrder = (scopeKey: string, active: RuntimeEvent[]) => string[];

// Keep schema-v2.sql in sync. Embedding the schema makes compiled/npm installs independent of SQL asset copying.
export const runtimeSchema = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS runtime_scopes (
  scope_key TEXT PRIMARY KEY, device_id TEXT NOT NULL, project_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  allow_writes INTEGER NOT NULL CHECK(allow_writes IN (0,1)),
  allow_execution INTEGER NOT NULL CHECK(allow_execution IN (0,1)),
  allow_git INTEGER NOT NULL CHECK(allow_git IN (0,1)),
  worktree_only INTEGER NOT NULL CHECK(worktree_only IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  root_hash TEXT, permission_revision INTEGER,
  UNIQUE(device_id,project_id)
);
CREATE TABLE IF NOT EXISTS runtime_sessions (
  id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key),
  status TEXT NOT NULL CHECK(status IN ('idle','running','waiting_approval')),
  messages TEXT NOT NULL CHECK(json_valid(messages) AND json_type(messages)='array'),
  token_est INTEGER NOT NULL CHECK(token_est>=0), followup_depth INTEGER NOT NULL DEFAULT 0 CHECK(followup_depth BETWEEN 0 AND 5),
  updated_at INTEGER NOT NULL, UNIQUE(id,scope_key)
);
CREATE INDEX IF NOT EXISTS runtime_sessions_scope ON runtime_sessions(scope_key,updated_at DESC);
CREATE TABLE IF NOT EXISTS runtime_session_pointers (
  session_id TEXT PRIMARY KEY REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  harness TEXT CHECK(harness IS NULL OR harness IN ('claude','codex','pi')),
  vendor_session_id TEXT, worktree_path TEXT, branch_name TEXT, last_summary TEXT, last_diff_stat TEXT,
  turn_count INTEGER CHECK(turn_count IS NULL OR turn_count>=0), runner_id TEXT, model TEXT
);
CREATE TABLE IF NOT EXISTS runtime_events (
  id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key),
  source TEXT NOT NULL, dedupe_key TEXT NOT NULL, session_id TEXT,
  payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object'),
  status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, error TEXT, run_group TEXT,
  UNIQUE(source,dedupe_key), FOREIGN KEY(session_id,scope_key) REFERENCES runtime_sessions(id,scope_key)
);
CREATE INDEX IF NOT EXISTS runtime_events_pending ON runtime_events(scope_key,status,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS runtime_events_one_running ON runtime_events(scope_key) WHERE status='running' AND run_group IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS runtime_events_session_running ON runtime_events(session_id) WHERE status='running' AND session_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS runtime_events_exclusion BEFORE UPDATE OF status,run_group ON runtime_events WHEN NEW.status='running' BEGIN
  SELECT RAISE(ABORT,'Runtime scope execution conflict') WHERE EXISTS (
    SELECT 1 FROM runtime_events e WHERE e.scope_key=NEW.scope_key AND e.status='running' AND e.id<>NEW.id
    AND (NEW.run_group IS NULL OR e.run_group IS NULL OR e.run_group<>NEW.run_group));
END;
CREATE TABLE IF NOT EXISTS runtime_timers (
  id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key),
  kind TEXT NOT NULL CHECK(kind IN ('follow_up','schedule','dreaming')),
  cron_expr TEXT, interval_sec INTEGER, session_id TEXT,
  precheck TEXT CHECK(precheck IS NULL OR (json_valid(precheck) AND json_type(precheck)='object')),
  last_hash TEXT, next_run_at INTEGER NOT NULL, prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), followup_depth INTEGER NOT NULL CHECK(followup_depth BETWEEN 0 AND 5),
  FOREIGN KEY(session_id,scope_key) REFERENCES runtime_sessions(id,scope_key)
);
CREATE INDEX IF NOT EXISTS runtime_timers_due ON runtime_timers(enabled,next_run_at);
CREATE UNIQUE INDEX IF NOT EXISTS runtime_timers_one_followup ON runtime_timers(session_id) WHERE kind='follow_up' AND enabled=1;
CREATE TABLE IF NOT EXISTS runtime_deferred_calls (
  id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key), session_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL, tool_name TEXT NOT NULL,
  tool_args TEXT NOT NULL CHECK(json_valid(tool_args) AND json_type(tool_args)='object'),
  risk_reason TEXT NOT NULL, preview TEXT NOT NULL CHECK(json_valid(preview) AND json_type(preview)='object'),
  expires_at INTEGER NOT NULL, decision TEXT CHECK(decision IN ('approved','rejected')),
  state TEXT NOT NULL CHECK(state IN ('pending','resolved','executing','executed','expired')), created_at INTEGER NOT NULL, decision_note TEXT,
  UNIQUE(session_id,tool_use_id), FOREIGN KEY(session_id,scope_key) REFERENCES runtime_sessions(id,scope_key)
);
CREATE INDEX IF NOT EXISTS runtime_deferred_expiry ON runtime_deferred_calls(state,expires_at);
CREATE TABLE IF NOT EXISTS runtime_outbox (
  id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key), session_id TEXT,
  channel TEXT NOT NULL CHECK(channel IN ('dashboard','wecom','telegram','webpush')),
  kind TEXT NOT NULL CHECK(kind IN ('outcome','approval_card','alert')), dedupe_key TEXT,
  payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object'),
  status TEXT NOT NULL CHECK(status IN ('queued','sending','sent','dead')), retry_count INTEGER NOT NULL CHECK(retry_count>=0),
  next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, error TEXT,
  FOREIGN KEY(session_id,scope_key) REFERENCES runtime_sessions(id,scope_key)
);
CREATE INDEX IF NOT EXISTS runtime_outbox_due ON runtime_outbox(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS runtime_outbox_dedupe ON runtime_outbox(scope_key,channel,dedupe_key,created_at DESC);
CREATE TABLE IF NOT EXISTS runtime_hourly_usage (
  scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key), hour_start INTEGER NOT NULL,
  tokens INTEGER NOT NULL CHECK(tokens>=0), PRIMARY KEY(scope_key,hour_start)
);
CREATE TABLE IF NOT EXISTS runtime_hourly_runs (
  scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key), hour_start INTEGER NOT NULL,
  runs_started INTEGER NOT NULL CHECK(runs_started>=0), PRIMARY KEY(scope_key,hour_start)
);
`;

type Row = Record<string, SQLOutputValue>;
type EnqueueInput = { scopeKey: string; source: string; dedupeKey: string; payload: Record<string, unknown>; sessionId?: string | null };
function text(value: unknown, label: string, allowEmpty = false): asserts value is string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.includes('\0')) throw new Error(`Invalid ${label}`);
}
function integer(value: number, label: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${label}`);
}
function bool(value: unknown, label: string): asserts value is boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid ${label}`);
}
function json(value: unknown, array = false): string {
  if (!value || typeof value !== 'object' || Array.isArray(value) !== array) throw new Error('Expected JSON object');
  const result = JSON.stringify(value);
  // Canonical object keys make dedupe comparisons independent of JSON member order.
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)])) : item;
  return JSON.stringify(canonical(JSON.parse(result)));
}
function scope(row: Row): ScopeBinding {
  return { scopeKey: row.scope_key as string, deviceId: row.device_id as string, projectId: row.project_id as string,
    enabled: !!row.enabled, allowWrites: !!row.allow_writes, allowExecution: !!row.allow_execution, allowGit: !!row.allow_git,
    worktreeOnly: !!row.worktree_only, createdAt: row.created_at as number, updatedAt: row.updated_at as number,
    ...(row.root_hash ? { rootHash: row.root_hash as string } : {}), ...(row.permission_revision !== null && row.permission_revision !== undefined ? { permissionRevision: row.permission_revision as number } : {}) };
}
function event(row: Row): RuntimeEvent {
  return { id: row.id as string, scopeKey: row.scope_key as string, source: row.source as string, dedupeKey: row.dedupe_key as string,
    sessionId: row.session_id as string | null, payload: JSON.parse(row.payload as string), status: row.status as RuntimeEvent['status'],
    createdAt: row.created_at as number, startedAt: row.started_at as number | null, finishedAt: row.finished_at as number | null, error: row.error as string | null,
    ...(row.run_group ? { runGroup: row.run_group as string } : {}) };
}
function session(row: Row): RuntimeSession {
  return { id: row.id as string, scopeKey: row.scope_key as string, status: row.status as RuntimeSession['status'],
    messages: JSON.parse(row.messages as string), tokenEst: row.token_est as number, followupDepth: row.followup_depth as number, updatedAt: row.updated_at as number,
    ...(row.pointer_harness ? { harness: row.pointer_harness as RuntimeSession['harness'] } : {}),
    ...(row.pointer_model !== null && row.pointer_model !== undefined ? { model: row.pointer_model as string } : {}),
    ...(row.pointer_vendor_session_id !== null && row.pointer_vendor_session_id !== undefined ? { vendorSessionId: row.pointer_vendor_session_id as string } : {}),
    ...(row.pointer_worktree_path !== null && row.pointer_worktree_path !== undefined ? { worktreePath: row.pointer_worktree_path as string } : {}),
    ...(row.pointer_branch_name !== null && row.pointer_branch_name !== undefined ? { branchName: row.pointer_branch_name as string } : {}),
    ...(row.pointer_last_summary !== null && row.pointer_last_summary !== undefined ? { lastSummary: row.pointer_last_summary as string } : {}),
    ...(row.pointer_last_diff_stat !== null && row.pointer_last_diff_stat !== undefined ? { lastDiffStat: row.pointer_last_diff_stat as string } : {}),
    ...(row.pointer_turn_count !== null && row.pointer_turn_count !== undefined ? { turnCount: row.pointer_turn_count as number } : {}),
    ...(row.pointer_runner_id !== null && row.pointer_runner_id !== undefined ? { runnerId: row.pointer_runner_id as string } : {}) };
}
function timer(row: Row): RuntimeTimer {
  return { id: row.id as string, scopeKey: row.scope_key as string, kind: row.kind as RuntimeTimer['kind'], cronExpr: row.cron_expr as string | null,
    intervalSec: row.interval_sec as number | null, sessionId: row.session_id as string | null,
    precheck: row.precheck === null ? null : JSON.parse(row.precheck as string), lastHash: (row.last_hash as string | null)?.toLowerCase() ?? null,
    nextRunAt: row.next_run_at as number, prompt: row.prompt as string, enabled: !!row.enabled, followupDepth: row.followup_depth as number };
}
function deferred(row: Row): DeferredCall {
  return { id: row.id as string, scopeKey: row.scope_key as string, sessionId: row.session_id as string, toolUseId: row.tool_use_id as string,
    toolName: row.tool_name as string, toolArgs: JSON.parse(row.tool_args as string), riskReason: row.risk_reason as string, preview: JSON.parse(row.preview as string),
    expiresAt: row.expires_at as number, decision: row.decision as DeferredCall['decision'], state: row.state as DeferredCall['state'], createdAt: row.created_at as number,
    ...(row.decision_note !== null && row.decision_note !== undefined ? { decisionNote: row.decision_note as string } : {}) };
}
function outbox(row: Row): OutboxItem {
  return { id: row.id as string, scopeKey: row.scope_key as string, sessionId: row.session_id as string | null, channel: row.channel as OutboxItem['channel'],
    kind: row.kind as OutboxItem['kind'], dedupeKey: row.dedupe_key as string | null, payload: JSON.parse(row.payload as string),
    status: row.status as OutboxItem['status'], retryCount: row.retry_count as number, nextAttemptAt: row.next_attempt_at as number,
    createdAt: row.created_at as number, sentAt: row.sent_at as number | null, error: row.error as string | null };
}

/** Shares the legacy Store's connection without changing its user_version or historical records. */
export class RuntimeStore extends EventEmitter<{ event: [RuntimeEvent] }> {
  private transactionSequence = 0;
  private notifications: RuntimeEvent[][] = [];
  constructor(readonly db: DatabaseSync) {
    super();
    // Add the grouping column before creating indexes/triggers on an older database.
    const eventColumns = db.prepare('PRAGMA table_info(runtime_events)').all();
    if (eventColumns.length && !eventColumns.some(row => row.name === 'run_group')) {
      db.exec('ALTER TABLE runtime_events ADD COLUMN run_group TEXT; DROP INDEX IF EXISTS runtime_events_one_running');
    }
    db.exec(runtimeSchema);
    const columns = new Set(db.prepare('PRAGMA table_info(runtime_scopes)').all().map(row => row.name));
    if (!columns.has('root_hash')) db.exec('ALTER TABLE runtime_scopes ADD COLUMN root_hash TEXT');
    if (!columns.has('permission_revision')) db.exec('ALTER TABLE runtime_scopes ADD COLUMN permission_revision INTEGER');
    const pointerColumns = new Set(db.prepare('PRAGMA table_info(runtime_session_pointers)').all().map(row => row.name));
    if (!pointerColumns.has('model')) db.exec('ALTER TABLE runtime_session_pointers ADD COLUMN model TEXT');
    const deferredColumns = new Set(db.prepare('PRAGMA table_info(runtime_deferred_calls)').all().map(row => row.name));
    if (!deferredColumns.has('decision_note')) db.exec('ALTER TABLE runtime_deferred_calls ADD COLUMN decision_note TEXT');
    // Earlier releases allowed twelve hours. Tighten only live approvals, preserving their records and decisions.
    db.prepare(`UPDATE runtime_deferred_calls SET expires_at=created_at+?
      WHERE state IN ('pending','resolved') AND expires_at-created_at>?`).run(MAX_APPROVAL_TTL_MS, MAX_APPROVAL_TTL_MS);
  }

  /** Callbacks must be synchronous. Nested runtime operations use SQLite savepoints. */
  transaction<T>(fn: () => T): T {
    const name = `runtime_${++this.transactionSequence}`;
    const outermost = !this.db.isTransaction;
    this.db.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    const pending: RuntimeEvent[] = [];
    this.notifications.push(pending);
    let result: T;
    try {
      result = fn();
      if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) throw new Error('Runtime transactions must be synchronous');
      this.db.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${name}`);
    } catch (error) {
      this.db.exec(outermost ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
      this.notifications.pop();
      throw error;
    }
    this.notifications.pop();
    const parent = this.notifications.at(-1);
    if (parent) parent.push(...pending);
    else if (!outermost && pending.length) {
      // The legacy Store may own the surrounding synchronous transaction. Its savepoint is not a commit.
      // After its callback returns, publish only records that survived its commit rather than its rollback.
      queueMicrotask(() => {
        if (!this.db.isOpen || this.db.isTransaction) return;
        for (const value of pending) { const committed = this.getEvent(value.id); if (committed) this.emit('event', committed); }
      });
    }
    else for (const value of pending) this.emit('event', value);
    return result;
  }

  private requireScope(scopeKey: string): ScopeBinding {
    text(scopeKey, 'scope key');
    const value = this.getScope(scopeKey);
    if (!value) throw new Error('Unknown runtime scope');
    return value;
  }
  private requireSession(id: string, scopeKey: string): RuntimeSession {
    const value = this.getSession(id);
    if (!value || value.scopeKey !== scopeKey) throw new Error('Session does not belong to this scope');
    return value;
  }

  upsertScope(input: ScopeBinding): ScopeBinding {
    text(input.scopeKey, 'scope key'); text(input.deviceId, 'device ID'); text(input.projectId, 'project ID');
    for (const key of ['enabled', 'allowWrites', 'allowExecution', 'allowGit', 'worktreeOnly'] as const) bool(input[key], key);
    integer(input.createdAt, 'scope creation time'); integer(input.updatedAt, 'scope update time');
    if (input.rootHash !== undefined && !/^[a-f0-9]{64}$/.test(input.rootHash)) throw new Error('Invalid scope directory fingerprint');
    if (input.permissionRevision !== undefined) integer(input.permissionRevision, 'scope permission revision');
    return this.transaction(() => {
      const existing = this.getScope(input.scopeKey);
      if (existing && (existing.deviceId !== input.deviceId || existing.projectId !== input.projectId)) throw new Error('An existing scope cannot be rebound to another workspace');
      const collision = this.db.prepare('SELECT scope_key FROM runtime_scopes WHERE device_id=? AND project_id=? AND scope_key<>?').get(input.deviceId, input.projectId, input.scopeKey);
      if (collision) throw new Error('This workspace is already bound to another scope');
      this.db.prepare(`INSERT INTO runtime_scopes VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET
        enabled=excluded.enabled,allow_writes=excluded.allow_writes,allow_execution=excluded.allow_execution,
        allow_git=excluded.allow_git,worktree_only=excluded.worktree_only,updated_at=excluded.updated_at,
        root_hash=excluded.root_hash,permission_revision=excluded.permission_revision`)
        .run(input.scopeKey, input.deviceId, input.projectId, +input.enabled, +input.allowWrites, +input.allowExecution, +input.allowGit, +input.worktreeOnly, input.createdAt, input.updatedAt,
          input.rootHash ?? existing?.rootHash ?? null, input.permissionRevision ?? existing?.permissionRevision ?? null);
      return this.getScope(input.scopeKey)!;
    });
  }
  getScope(key: string): ScopeBinding | undefined { const row = this.db.prepare('SELECT * FROM runtime_scopes WHERE scope_key=?').get(key); return row && scope(row); }
  listScopes(): ScopeBinding[] { return this.db.prepare('SELECT * FROM runtime_scopes ORDER BY created_at,scope_key').all().map(scope); }

  enqueueEvent(input: EnqueueInput, now = Date.now()): { event: RuntimeEvent; inserted: boolean } {
    integer(now, 'event time'); text(input.source, 'event source'); text(input.dedupeKey, 'event dedupe key');
    const payload = json(input.payload), sessionId = input.sessionId ?? null;
    return this.transaction(() => {
      this.requireScope(input.scopeKey);
      if (sessionId !== null) this.requireSession(sessionId, input.scopeKey);
      if (sessionId && (/^(webhook|schedule|dreaming)([.:/]|$)/i.test(input.source)
        || ['schedule', 'dreaming'].includes(String(input.payload.kind))
        || (input.source === 'timer' && input.payload.kind !== 'follow_up'))) throw new Error('Webhook and schedule events require a fresh session');
      const existing = this.db.prepare('SELECT * FROM runtime_events WHERE source=? AND dedupe_key=?').get(input.source, input.dedupeKey);
      if (existing) {
        const found = event(existing);
        if (found.scopeKey !== input.scopeKey || (sessionId !== null && found.sessionId !== sessionId) || json(found.payload) !== payload) throw new Error('Conflicting event dedupe key reuse');
        return { event: found, inserted: false };
      }
      const value: RuntimeEvent = { ...input, id: randomUUID(), sessionId, status: 'pending', createdAt: now, startedAt: null, finishedAt: null, error: null, payload: JSON.parse(payload) };
      this.db.prepare('INSERT INTO runtime_events(id,scope_key,source,dedupe_key,session_id,payload,status,created_at,started_at,finished_at,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(value.id, value.scopeKey, value.source, value.dedupeKey, sessionId, payload, value.status, now, null, null, null);
      this.notifications.at(-1)!.push(value);
      return { event: value, inserted: true };
    });
  }
  hasClaimableEvent(scopeKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM runtime_events e WHERE ${claimableEvent} LIMIT 1`).get(scopeKey, 1);
  }
  claimNextPendingEvent(scopeKey: string, now = Date.now(), deferWaitingSessions = false, admit?: (candidate: RuntimeEvent, active: RuntimeEvent[]) => string | null | false, order?: EventOrder): RuntimeEvent | undefined {
    integer(now, 'claim time');
    bool(deferWaitingSessions, 'defer waiting sessions');
    return this.transaction(() => {
      if (!this.getScope(scopeKey)?.enabled) return;
      const active = this.db.prepare("SELECT * FROM runtime_events WHERE scope_key=? AND status='running'").all(scopeKey).map(event);
      // The legacy ScopeWorker keeps its historical exclusive claim contract.
      if (!admit && active.length) return;
      const ids = order ? order(scopeKey, active) : this.db.prepare(`SELECT e.id FROM runtime_events e
        WHERE ${claimableEvent} ORDER BY e.created_at,e.rowid LIMIT 200`).all(scopeKey, +deferWaitingSessions).map(row => String(row.id));
      const read = this.db.prepare(`SELECT e.* FROM runtime_events e WHERE e.id=? AND ${claimableEvent}`);
      for (const id of ids) {
        const row = read.get(id, scopeKey, +deferWaitingSessions);
        if (!row) continue;
        const candidate = event(row), group = admit ? admit(candidate, active) : null;
        if (group === false) continue;
        if (active.some(item => group === null || !item.runGroup || item.runGroup !== group)) continue;
        this.db.prepare("UPDATE runtime_events SET status='running',started_at=?,finished_at=NULL,error=NULL,run_group=? WHERE id=? AND status='pending'").run(now, group, row.id!);
        return this.getEvent(row.id as string);
      }
      return;
    });
  }
  getEvent(id: string): RuntimeEvent | undefined { const row = this.db.prepare('SELECT * FROM runtime_events WHERE id=?').get(id); return row && event(row); }
  bindEventSession(eventId: string, sessionId: string): void {
    this.transaction(() => {
      const value = this.getEvent(eventId);
      if (!value) throw new Error('Unknown runtime event');
      this.requireSession(sessionId, value.scopeKey);
      if (value.sessionId && value.sessionId !== sessionId) throw new Error('Event is already bound to a different session');
      if (!['pending', 'running'].includes(value.status)) throw new Error('Completed events cannot be rebound');
      this.db.prepare('UPDATE runtime_events SET session_id=? WHERE id=?').run(sessionId, eventId);
    });
  }
  markEvent(id: string, status: 'done' | 'failed' | 'pending', error?: string, now = Date.now()): void {
    integer(now, 'event completion time');
    if (!['done', 'failed', 'pending'].includes(status)) throw new Error('Invalid event status');
    this.transaction(() => {
      const result = this.db.prepare(`UPDATE runtime_events SET status=?,error=?,finished_at=?,started_at=CASE WHEN ?='pending' THEN NULL ELSE started_at END WHERE id=?`)
        .run(status, error?.slice(0, 2048) ?? null, status === 'pending' ? null : now, status, id);
      if (!result.changes) throw new Error('Unknown runtime event');
      if (status !== 'pending') {
        // Hot approvals dispatch in their origin's CLI turn and have no separate resume event.
        this.db.prepare(`UPDATE runtime_deferred_calls SET state='executed' WHERE state='executing'
          AND json_extract(preview,'$.localHarness')=1 AND json_extract(preview,'$.eventId')=?
          AND NOT EXISTS (SELECT 1 FROM runtime_events e WHERE e.source='approval' AND e.dedupe_key=runtime_deferred_calls.id)`)
          .run(id);
      }
    });
  }
  listEvents(scopeKey?: string, limit = 100): RuntimeEvent[] {
    integer(limit, 'event limit', 1, 10000);
    return (scopeKey === undefined ? this.db.prepare('SELECT * FROM runtime_events ORDER BY created_at DESC,rowid DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM runtime_events WHERE scope_key=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(scopeKey, limit)).map(event);
  }
  pendingScopes(): string[] {
    return this.db.prepare(`SELECT e.scope_key FROM runtime_events e JOIN runtime_scopes s ON s.scope_key=e.scope_key
      WHERE e.status='pending' AND s.enabled=1 GROUP BY e.scope_key ORDER BY MIN(e.created_at),e.scope_key`).all().map(row => row.scope_key as string);
  }

  createSession(scopeKey: string, now = Date.now(), metadata: RuntimeSessionHarnessMetadata = {}): RuntimeSession {
    this.requireScope(scopeKey); integer(now, 'session time'); this.validateSessionMetadata(metadata);
    const value: RuntimeSession = { id: randomUUID(), scopeKey, status: 'idle', messages: [], tokenEst: 0, followupDepth: 0, updatedAt: now, ...metadata };
    this.transaction(() => {
      this.db.prepare('INSERT INTO runtime_sessions VALUES(?,?,?,?,?,?,?)').run(value.id, scopeKey, value.status, '[]', 0, 0, now);
      this.saveSessionMetadata(value.id, metadata);
    });
    return this.getSession(value.id)!;
  }
  getSession(id: string): RuntimeSession | undefined {
    const row = this.db.prepare(`SELECT s.*,p.harness AS pointer_harness,p.model AS pointer_model,p.vendor_session_id AS pointer_vendor_session_id,
      p.worktree_path AS pointer_worktree_path,p.branch_name AS pointer_branch_name,p.last_summary AS pointer_last_summary,
      p.last_diff_stat AS pointer_last_diff_stat,p.turn_count AS pointer_turn_count,p.runner_id AS pointer_runner_id
      FROM runtime_sessions s LEFT JOIN runtime_session_pointers p ON p.session_id=s.id WHERE s.id=?`).get(id);
    return row && session(row);
  }
  private validateSessionMetadata(metadata: RuntimeSessionHarnessMetadata): void {
    if (metadata.harness !== undefined && !['claude', 'codex', 'pi'].includes(metadata.harness)) throw new Error('Invalid session harness');
    if (metadata.model !== undefined && (!metadata.model.trim() || Buffer.byteLength(metadata.model) > 256 || /[\0\r\n]/.test(metadata.model))) throw new Error('Invalid session model');
    for (const key of ['vendorSessionId', 'worktreePath', 'branchName', 'runnerId'] as const) {
      if (metadata[key] !== undefined) text(metadata[key], `session ${key}`);
    }
    for (const key of ['lastSummary', 'lastDiffStat'] as const) {
      if (metadata[key] !== undefined) text(metadata[key], `session ${key}`, true);
    }
    if (metadata.turnCount !== undefined) integer(metadata.turnCount, 'session turn count');
  }
  private saveSessionMetadata(id: string, metadata: RuntimeSessionHarnessMetadata): void {
    this.db.prepare(`INSERT INTO runtime_session_pointers(session_id,harness,model,vendor_session_id,worktree_path,branch_name,last_summary,last_diff_stat,turn_count,runner_id)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET harness=excluded.harness,model=excluded.model,
      vendor_session_id=excluded.vendor_session_id,worktree_path=excluded.worktree_path,branch_name=excluded.branch_name,
      last_summary=excluded.last_summary,last_diff_stat=excluded.last_diff_stat,turn_count=excluded.turn_count,runner_id=excluded.runner_id`)
      .run(id, metadata.harness ?? null, metadata.model ?? null, metadata.vendorSessionId ?? null, metadata.worktreePath ?? null, metadata.branchName ?? null,
        metadata.lastSummary ?? null, metadata.lastDiffStat ?? null, metadata.turnCount ?? null, metadata.runnerId ?? null);
  }
  saveSession(value: RuntimeSession): RuntimeSession {
    const current = this.requireSession(value.id, value.scopeKey);
    if (!['idle', 'running', 'waiting_approval'].includes(value.status)) throw new Error('Invalid session status');
    integer(value.tokenEst, 'session tokens'); integer(value.followupDepth, 'follow-up depth', 0, 5); integer(value.updatedAt, 'session time');
    const messages = json(value.messages, true);
    for (const message of value.messages) {
      if (!message || !['user', 'assistant', 'tool'].includes(message.role) || typeof message.content !== 'string') throw new Error('Invalid session message');
    }
    this.validateSessionMetadata(value);
    const harnessChanged = value.harness !== undefined && value.harness !== current.harness;
    const metadata: RuntimeSessionHarnessMetadata = {
      harness: value.harness ?? current.harness,
      model: harnessChanged ? undefined : value.model !== undefined ? value.model : current.model,
      vendorSessionId: value.vendorSessionId !== undefined ? value.vendorSessionId : harnessChanged ? undefined : current.vendorSessionId,
      worktreePath: value.worktreePath ?? current.worktreePath,
      branchName: value.branchName ?? current.branchName,
      lastSummary: value.lastSummary ?? current.lastSummary,
      lastDiffStat: value.lastDiffStat ?? current.lastDiffStat,
      turnCount: value.turnCount ?? current.turnCount,
      runnerId: value.runnerId ?? current.runnerId,
    };
    this.validateSessionMetadata(metadata);
    return this.transaction(() => {
      this.db.prepare('UPDATE runtime_sessions SET status=?,messages=?,token_est=?,followup_depth=?,updated_at=? WHERE id=?')
        .run(value.status, messages, value.tokenEst, value.followupDepth, value.updatedAt, value.id);
      this.saveSessionMetadata(value.id, metadata);
      return this.getSession(value.id)!;
    });
  }
  listSessions(scopeKey?: string, limit = 100): RuntimeSession[] {
    integer(limit, 'session limit', 1, 10000);
    const select = `SELECT s.*,p.harness AS pointer_harness,p.model AS pointer_model,p.vendor_session_id AS pointer_vendor_session_id,
      p.worktree_path AS pointer_worktree_path,p.branch_name AS pointer_branch_name,p.last_summary AS pointer_last_summary,
      p.last_diff_stat AS pointer_last_diff_stat,p.turn_count AS pointer_turn_count,p.runner_id AS pointer_runner_id
      FROM runtime_sessions s LEFT JOIN runtime_session_pointers p ON p.session_id=s.id`;
    return (scopeKey === undefined ? this.db.prepare(`${select} ORDER BY s.updated_at DESC,s.rowid DESC LIMIT ?`).all(limit)
      : this.db.prepare(`${select} WHERE s.scope_key=? ORDER BY s.updated_at DESC,s.rowid DESC LIMIT ?`).all(scopeKey, limit)).map(session);
  }

  putTimer(value: RuntimeTimer): RuntimeTimer {
    text(value.id, 'timer ID'); this.requireScope(value.scopeKey); bool(value.enabled, 'timer enabled'); text(value.prompt, 'timer prompt');
    integer(value.nextRunAt, 'timer due time'); integer(value.followupDepth, 'follow-up depth', 0, 5);
    const prior = this.getTimer(value.id);
    if (prior && (prior.scopeKey !== value.scopeKey || prior.sessionId !== value.sessionId || prior.kind !== value.kind)) throw new Error('Timer routing cannot be changed');
    if (value.kind === 'follow_up') {
      if (!value.sessionId || value.cronExpr !== null || value.intervalSec !== null || value.precheck !== null || value.followupDepth < 1) throw new Error('Invalid follow-up timer');
      this.requireSession(value.sessionId, value.scopeKey);
    } else if (value.kind === 'schedule' || value.kind === 'dreaming') {
      if (value.sessionId !== null || (value.cronExpr !== null && value.intervalSec !== null)
        || (value.kind === 'dreaming' && value.cronExpr === null && value.intervalSec === null)) throw new Error('Schedules require a fresh session and at most one recurrence; dreaming requires recurrence');
      if (value.intervalSec !== null) integer(value.intervalSec, 'timer interval seconds', 1, 366 * 86400);
      if (value.cronExpr !== null) nextCronRun(value.cronExpr, value.nextRunAt);
    } else throw new Error('Invalid timer kind');
    if (value.precheck) {
      text(value.precheck.executable, 'probe executable');
      if (!Array.isArray(value.precheck.args) || value.precheck.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Invalid probe arguments');
      if (value.precheck.cwd !== undefined) text(value.precheck.cwd, 'probe working directory');
      if (value.precheck.timeoutMs !== undefined) integer(value.precheck.timeoutMs, 'probe timeout', 1, 30000);
    }
    if (value.lastHash !== null && !/^[a-f\d]{64}$/i.test(value.lastHash)) throw new Error('Invalid precheck SHA-256');
    this.db.prepare(`INSERT INTO runtime_timers VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      cron_expr=excluded.cron_expr,interval_sec=excluded.interval_sec,precheck=excluded.precheck,last_hash=excluded.last_hash,
      next_run_at=excluded.next_run_at,prompt=excluded.prompt,enabled=excluded.enabled,followup_depth=excluded.followup_depth`)
      .run(value.id, value.scopeKey, value.kind, value.cronExpr, value.intervalSec, value.sessionId, value.precheck ? json(value.precheck) : null,
        value.lastHash?.toLowerCase() ?? null, value.nextRunAt, value.prompt, +value.enabled, value.followupDepth);
    return this.getTimer(value.id)!;
  }
  getTimer(id: string): RuntimeTimer | undefined { const row = this.db.prepare('SELECT * FROM runtime_timers WHERE id=?').get(id); return row && timer(row); }
  listTimers(scopeKey?: string): RuntimeTimer[] {
    return (scopeKey === undefined ? this.db.prepare('SELECT * FROM runtime_timers ORDER BY next_run_at,rowid').all()
      : this.db.prepare('SELECT * FROM runtime_timers WHERE scope_key=? ORDER BY next_run_at,rowid').all(scopeKey)).map(timer);
  }
  dueTimers(now = Date.now()): RuntimeTimer[] {
    integer(now, 'timer clock');
    return this.db.prepare(`SELECT t.* FROM runtime_timers t JOIN runtime_scopes s ON s.scope_key=t.scope_key
      WHERE t.enabled=1 AND s.enabled=1 AND t.next_run_at<=? ORDER BY t.next_run_at,t.rowid`).all(now).map(timer);
  }
  deleteTimer(id: string): void { this.db.prepare('DELETE FROM runtime_timers WHERE id=?').run(id); }

  createDeferred(input: Omit<DeferredCall, 'id' | 'decision' | 'state' | 'createdAt'>): DeferredCall {
    const now = Date.now();
    integer(input.expiresAt, 'approval expiry', now + 1, now + MAX_APPROVAL_TTL_MS);
    text(input.toolUseId, 'tool use ID'); text(input.toolName, 'tool name'); text(input.riskReason, 'risk reason');
    const args = json(input.toolArgs), preview = json(input.preview);
    return this.transaction(() => {
      this.requireScope(input.scopeKey); this.requireSession(input.sessionId, input.scopeKey);
      const prior = this.db.prepare('SELECT * FROM runtime_deferred_calls WHERE session_id=? AND tool_use_id=?').get(input.sessionId, input.toolUseId);
      if (prior) {
        const found = deferred(prior);
        if (found.toolName !== input.toolName || json(found.toolArgs) !== args || found.scopeKey !== input.scopeKey
          || json(found.preview) !== preview) throw new Error('Conflicting deferred tool call');
        return found;
      }
      const value: DeferredCall = { ...input, id: randomUUID(), decision: null, state: 'pending', createdAt: now };
      this.db.prepare(`INSERT INTO runtime_deferred_calls(id,scope_key,session_id,tool_use_id,tool_name,tool_args,risk_reason,preview,expires_at,decision,state,created_at,decision_note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(value.id, value.scopeKey, value.sessionId, value.toolUseId, value.toolName, args, value.riskReason, preview, value.expiresAt, null, 'pending', now, null);
      this.db.prepare("UPDATE runtime_sessions SET status='waiting_approval',updated_at=? WHERE id=?").run(now, value.sessionId);
      return this.getDeferred(value.id)!;
    });
  }
  getDeferred(id: string): DeferredCall | undefined { const row = this.db.prepare('SELECT * FROM runtime_deferred_calls WHERE id=?').get(id); return row && deferred(row); }
  listDeferred(scopeKey?: string): DeferredCall[] {
    return (scopeKey === undefined ? this.db.prepare('SELECT * FROM runtime_deferred_calls ORDER BY created_at DESC,rowid DESC').all()
      : this.db.prepare('SELECT * FROM runtime_deferred_calls WHERE scope_key=? ORDER BY created_at DESC,rowid DESC').all(scopeKey)).map(deferred);
  }
  resolveDeferred(id: string, decision: 'approved' | 'rejected', now = Date.now(), note?: string): { call: DeferredCall; event: RuntimeEvent } {
    const result = this.decideDeferred(id, decision, now, note, true);
    if (!result?.event) throw new Error('Approval has expired');
    return { call: result.call, event: result.event };
  }
  /** Resolve an approval while its originating CLI request is still hot; no resume event is created. */
  resolveDeferredHot(id: string, decision: 'approved' | 'rejected', note?: string, now = Date.now()): DeferredCall {
    const result = this.decideDeferred(id, decision, now, note, false);
    if (!result) throw new Error('Approval has expired');
    return result.call;
  }
  private decideDeferred(id: string, decision: 'approved' | 'rejected', now: number, note: string | undefined, enqueueResume: boolean): { call: DeferredCall; event?: RuntimeEvent } | undefined {
    if (decision !== 'approved' && decision !== 'rejected') throw new Error('Invalid approval decision');
    integer(now, 'approval time');
    if (note !== undefined) {
      text(note, 'approval decision note', true);
      note = note.slice(0, 2048);
    }
    return this.transaction(() => {
      const call = this.getDeferred(id);
      if (!call) throw new Error('Unknown deferred call');
      if (call.expiresAt <= now && ['pending', 'resolved'].includes(call.state)) { this.expireCall(call, now); return undefined; }
      if (call.state !== 'pending' || call.decision !== null) throw new Error('Approval decision has already been consumed');
      this.requireSession(call.sessionId, call.scopeKey);
      const update = this.db.prepare("UPDATE runtime_deferred_calls SET decision=?,state='resolved',decision_note=? WHERE id=? AND state='pending' AND decision IS NULL")
        .run(decision, note ?? null, id);
      if (!update.changes) throw new Error('Approval decision has already been consumed');
      if (!enqueueResume) {
        // Persist consumption before releasing the live CLI. A lost response can never authorize a replay.
        this.db.prepare('UPDATE runtime_deferred_calls SET state=? WHERE id=?').run(decision === 'approved' ? 'executing' : 'executed', id);
        this.db.prepare("UPDATE runtime_sessions SET status='running',updated_at=? WHERE id=?").run(now, call.sessionId);
        return { call: this.getDeferred(id)! };
      }
      const payload: Record<string, unknown> = { deferredId: call.id, decision };
      if (note !== undefined) payload.note = note;
      const resume = this.enqueueEvent({ scopeKey: call.scopeKey, source: 'approval', dedupeKey: call.id,
        sessionId: call.sessionId, payload }, now).event;
      return { call: this.getDeferred(id)!, event: resume };
    });
  }
  beginDeferred(id: string, now = Date.now()): boolean {
    integer(now, 'approval execution time');
    return this.transaction(() => {
      const value = this.getDeferred(id);
      if (!value) return false;
      if (value.expiresAt <= now && ['pending', 'resolved'].includes(value.state)) { this.expireCall(value, now); return false; }
      return !!this.db.prepare("UPDATE runtime_deferred_calls SET state='executing' WHERE id=? AND state='resolved' AND decision='approved' AND expires_at>?").run(id, now).changes;
    });
  }
  /** Consume an invalid approved decision without claiming that dispatch began. Safe to repeat. */
  invalidateDeferred(id: string): boolean {
    return !!this.db.prepare("UPDATE runtime_deferred_calls SET state='executed' WHERE id=? AND state='resolved' AND decision='approved'").run(id).changes;
  }
  finishDeferred(id: string): void {
    const result = this.db.prepare(`UPDATE runtime_deferred_calls SET state='executed' WHERE id=?
      AND (state='executing' OR (state='resolved' AND decision='rejected'))`).run(id);
    if (!result.changes && this.getDeferred(id)?.state !== 'executed') throw new Error('Deferred call was not started or rejected');
  }
  private expireCall(call: DeferredCall, now: number): void {
    this.db.prepare("UPDATE runtime_deferred_calls SET state='expired',decision='rejected' WHERE id=?").run(call.id);
    // An expiry resumes the exact frozen stack only to settle the outstanding tool result.
    this.enqueueEvent({ scopeKey: call.scopeKey, source: 'approval', dedupeKey: `${call.id}:expired`, sessionId: call.sessionId,
      payload: { deferredId: call.id, decision: 'rejected' } }, now);
  }
  expireDeferred(now = Date.now()): number {
    integer(now, 'approval expiry clock');
    return this.transaction(() => {
      const calls = this.db.prepare("SELECT * FROM runtime_deferred_calls WHERE state IN ('pending','resolved') AND expires_at<=?").all(now).map(deferred);
      for (const call of calls) this.expireCall(call, now);
      return calls.length;
    });
  }

  enqueueOutbox(input: Omit<OutboxItem, 'id' | 'status' | 'retryCount' | 'nextAttemptAt' | 'createdAt' | 'sentAt' | 'error'>, now = Date.now()): { item: OutboxItem; inserted: boolean } {
    integer(now, 'outbox time'); const payload = json(input.payload);
    if (!['dashboard', 'wecom', 'telegram', 'webpush'].includes(input.channel) || !['outcome', 'approval_card', 'alert'].includes(input.kind)) throw new Error('Invalid outbox channel or kind');
    if (input.dedupeKey !== null) text(input.dedupeKey, 'outbox dedupe key');
    return this.transaction(() => {
      this.requireScope(input.scopeKey);
      if (input.sessionId !== null) this.requireSession(input.sessionId, input.scopeKey);
      if (input.dedupeKey !== null) {
        const found = this.db.prepare(`SELECT * FROM runtime_outbox WHERE scope_key=? AND channel=? AND dedupe_key=?
          AND (created_at>? OR sent_at>?) ORDER BY created_at DESC,rowid DESC LIMIT 1`)
          .get(input.scopeKey, input.channel, input.dedupeKey, now - OUTBOX_DEDUPE_MS, now - OUTBOX_DEDUPE_MS);
        if (found) return { item: outbox(found), inserted: false };
      }
      const value: OutboxItem = { ...input, id: randomUUID(), payload: JSON.parse(payload), status: 'queued', retryCount: 0, nextAttemptAt: now, createdAt: now, sentAt: null, error: null };
      this.db.prepare('INSERT INTO runtime_outbox VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(value.id, value.scopeKey, value.sessionId, value.channel, value.kind, value.dedupeKey, payload, value.status, 0, now, now, null, null);
      return { item: value, inserted: true };
    });
  }
  getOutbox(id: string): OutboxItem | undefined { const row = this.db.prepare('SELECT * FROM runtime_outbox WHERE id=?').get(id); return row && outbox(row); }
  listOutbox(scopeKey?: string, limit = 100): OutboxItem[] {
    integer(limit, 'outbox limit', 1, 10000);
    return (scopeKey === undefined ? this.db.prepare('SELECT * FROM runtime_outbox ORDER BY created_at DESC,rowid DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM runtime_outbox WHERE scope_key=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(scopeKey, limit)).map(outbox);
  }
  dueOutbox(now = Date.now()): OutboxItem[] {
    integer(now, 'outbox clock');
    return this.db.prepare("SELECT * FROM runtime_outbox WHERE status='queued' AND next_attempt_at<=? ORDER BY next_attempt_at,created_at,rowid LIMIT 100").all(now).map(outbox);
  }
  updateOutbox(value: OutboxItem): void {
    this.transaction(() => {
      const previous = this.getOutbox(value.id);
      if (!previous) throw new Error('Unknown outbox item');
      for (const key of ['scopeKey', 'sessionId', 'channel', 'kind', 'dedupeKey', 'createdAt'] as const) if (previous[key] !== value[key]) throw new Error('Outbox routing cannot be changed');
      if (json(previous.payload) !== json(value.payload)) throw new Error('Outbox payload cannot be changed after enqueue');
      if (!['queued', 'sending', 'sent', 'dead'].includes(value.status)) throw new Error('Invalid outbox status');
      integer(value.retryCount, 'outbox retry count'); integer(value.nextAttemptAt, 'outbox retry time');
      if (value.retryCount < previous.retryCount) throw new Error('Outbox retry count cannot decrease');
      if (['sent', 'dead'].includes(previous.status) && (value.status !== previous.status || value.sentAt !== previous.sentAt)) throw new Error('Outbox terminal delivery state cannot be changed');
      if (value.sentAt !== null) integer(value.sentAt, 'outbox sent time');
      if ((value.status === 'sent') !== (value.sentAt !== null)) throw new Error('Sent outbox items require an acknowledgement timestamp');
      this.db.prepare('UPDATE runtime_outbox SET status=?,retry_count=?,next_attempt_at=?,sent_at=?,error=? WHERE id=?')
        .run(value.status, value.retryCount, value.nextAttemptAt, value.sentAt, value.error?.slice(0, 2048) ?? null, value.id);
    });
  }
  recentAlerts(scopeKey: string, now = Date.now()): OutboxItem[] {
    integer(now, 'recent alert clock');
    return this.db.prepare("SELECT * FROM runtime_outbox WHERE scope_key=? AND status='sent' AND sent_at>? ORDER BY sent_at DESC,rowid DESC").all(scopeKey, now - OUTBOX_DEDUPE_MS).map(outbox);
  }

  reserveRun(scopeKey: string, maxRuns = 12, now = Date.now()): boolean {
    integer(maxRuns, 'hourly run limit', 0, 12); integer(now, 'run reservation clock');
    return this.transaction(() => {
      this.requireScope(scopeKey);
      if (maxRuns === 0) return false;
      const hour = Math.floor(now / 3600000) * 3600000;
      const result = this.db.prepare(`INSERT INTO runtime_hourly_runs(scope_key,hour_start,runs_started) VALUES(?,?,1)
        ON CONFLICT(scope_key,hour_start) DO UPDATE SET runs_started=runtime_hourly_runs.runs_started+1
        WHERE runtime_hourly_runs.runs_started < ?`).run(scopeKey, hour, maxRuns);
      return result.changes === 1;
    });
  }
  runsStarted(scopeKey: string, now = Date.now()): number {
    integer(now, 'run usage clock'); this.requireScope(scopeKey);
    return (this.db.prepare('SELECT runs_started FROM runtime_hourly_runs WHERE scope_key=? AND hour_start=?')
      .get(scopeKey, Math.floor(now / 3600000) * 3600000)?.runs_started as number | undefined) ?? 0;
  }

  usage(scopeKey: string, now = Date.now()): number {
    integer(now, 'usage clock');
    return (this.db.prepare('SELECT tokens FROM runtime_hourly_usage WHERE scope_key=? AND hour_start=?').get(scopeKey, Math.floor(now / 3600000) * 3600000)?.tokens as number | undefined) ?? 0;
  }
  addUsage(scopeKey: string, tokens: number, now = Date.now()): void {
    this.requireScope(scopeKey); integer(tokens, 'token usage'); integer(now, 'usage clock');
    this.transaction(() => {
      if (!Number.isSafeInteger(this.usage(scopeKey, now) + tokens)) throw new Error('Token usage overflow');
      this.db.prepare(`INSERT INTO runtime_hourly_usage VALUES(?,?,?) ON CONFLICT(scope_key,hour_start) DO UPDATE SET tokens=tokens+excluded.tokens`)
        .run(scopeKey, Math.floor(now / 3600000) * 3600000, tokens);
    });
  }

  recoverInterrupted(): number {
    const now = Date.now();
    return this.transaction(() => {
      const result = this.db.prepare(`UPDATE runtime_events SET status='failed',finished_at=?,error='Server interrupted this run; effects are uncertain and were not replayed' WHERE status='running'`).run(now);
      // Old hot decisions had no resume event; cold decisions may have lost their claimed event before dispatch.
      // Neither can be reissued. A still-pending canonical resume remains safe to claim after restart.
      const stranded = this.db.prepare(`SELECT * FROM runtime_deferred_calls d WHERE d.state='resolved'
        AND json_extract(d.preview,'$.localHarness')=1 AND NOT EXISTS (SELECT 1 FROM runtime_events e
          WHERE e.source='approval' AND e.dedupe_key=d.id AND e.scope_key=d.scope_key AND e.session_id=d.session_id AND e.status='pending')`).all().map(deferred);
      for (const call of stranded) this.db.prepare('UPDATE runtime_deferred_calls SET state=? WHERE id=?')
        .run(call.decision === 'approved' ? 'expired' : 'executed', call.id);
      const interrupted = this.db.prepare(`SELECT s.*,p.harness AS pointer_harness,p.model AS pointer_model,p.vendor_session_id AS pointer_vendor_session_id,
        p.worktree_path AS pointer_worktree_path,p.branch_name AS pointer_branch_name,p.last_summary AS pointer_last_summary,
        p.last_diff_stat AS pointer_last_diff_stat,p.turn_count AS pointer_turn_count,p.runner_id AS pointer_runner_id
        FROM runtime_sessions s LEFT JOIN runtime_session_pointers p ON p.session_id=s.id WHERE s.status='running'
        OR EXISTS (SELECT 1 FROM runtime_deferred_calls d WHERE d.session_id=s.id AND d.state='executing')`).all().map(session);
      for (const call of stranded) {
        if (!interrupted.some(value => value.id === call.sessionId)) interrupted.push(this.requireSession(call.sessionId, call.scopeKey));
      }
      for (const value of interrupted) {
        const calls = this.listDeferred(value.scopeKey).filter(call => call.sessionId === value.id);
        const awaitingApproval = new Set(calls.filter(call => call.state === 'pending' || call.state === 'resolved').map(call => call.toolUseId));
        const answered = new Set(value.messages.filter(message => message.role === 'tool').map(message => message.toolCallId));
        for (const message of [...value.messages]) {
          if (message.role !== 'assistant') continue;
          for (const call of message.toolCalls ?? []) {
            if (answered.has(call.id) || awaitingApproval.has(call.id)) continue;
            value.messages.push({ role: 'tool', toolCallId: call.id,
              content: JSON.stringify({ status: 'outcome_unknown', error: 'Server interrupted execution; effects are uncertain. Inspect the workspace before retrying.' }) });
            answered.add(call.id);
          }
        }
        value.status = awaitingApproval.size ? 'waiting_approval' : 'idle';
        value.updatedAt = now;
        this.saveSession(value);
      }
      // Never re-execute an approved tool whose remote result was lost.
      this.db.prepare("UPDATE runtime_deferred_calls SET state='expired' WHERE state='executing'").run();
      this.expireDeferred(now);
      this.db.prepare(`UPDATE runtime_sessions SET status=CASE WHEN EXISTS (SELECT 1 FROM runtime_deferred_calls d
        WHERE d.session_id=runtime_sessions.id AND d.state IN ('pending','resolved')) THEN 'waiting_approval' ELSE 'idle' END,updated_at=? WHERE status='running'`).run(now);
      // Notification delivery is at-least-once: a lost remote ACK may produce a duplicate after restart.
      // A recovered attempt consumes retry budget and retains an explicit uncertainty diagnostic.
      this.db.prepare(`UPDATE runtime_outbox SET status=CASE WHEN retry_count+1>=? THEN 'dead' ELSE 'queued' END,
        retry_count=retry_count+1,next_attempt_at=?,error='Server interrupted delivery; downstream acknowledgement is uncertain' WHERE status='sending'`).run(OUTBOX_MAX_ATTEMPTS, now);
      return Number(result.changes);
    });
  }
}
