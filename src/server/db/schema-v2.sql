-- Runtime schema is independent of legacy records and PRAGMA user_version.
-- Keep synchronized with runtimeSchema in src/runtime/store.ts.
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
