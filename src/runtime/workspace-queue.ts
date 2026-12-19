import { z } from 'zod';
import { AppError } from '../shared/protocol.js';
import type { Work } from '../shared/workspace.js';
import { claimableEvent, type RuntimeStore } from './store.js';
import type { RuntimeEvent } from './types.js';

export const prioritySchema = z.enum(['high', 'normal', 'background']);
export type WorkPriority = z.infer<typeof prioritySchema>;
export const priorityChangeSchema = z.object({
  expectedRevision: z.number().int().positive(), expectedVersion: z.number().int().nonnegative(),
  requestKey: z.string().uuid(), priority: prioritySchema,
}).strict();

// One integer per work, not one update per waiter. The largest ticket in a
// scope is its service clock. No wall clock skew, restart or model traffic
// can manufacture time spent waiting.
const schema = `
CREATE TABLE IF NOT EXISTS work_queue (
  work_id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('high','normal','background')),
  version INTEGER NOT NULL DEFAULT 0, ticket INTEGER NOT NULL, wave INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS work_queue_clock ON work_queue(scope_key,ticket DESC);`;

const boost = { high: 2, normal: 1, background: 0 };
type Entry = { id: string; workId?: string; revision: number; ticket: number; priority: WorkPriority; wave: number };
const compare = (a: Entry, b: Entry) =>
  (a.ticket - boost[a.priority]) - (b.ticket - boost[b.priority]) || a.ticket - b.ticket;

/** Preserve FIFO boundaries for approvals, timers, and ordinary sessions.
 * Within each workspace segment ties retain the original module order. */
function ranked(rows: Entry[]) {
  const result: Entry[] = [];
  let start = 0;
  for (let i = 0; i <= rows.length; i++) {
    if (rows[i]?.workId) continue;
    for (const row of rows.slice(start, i).sort(compare)) result.push(row);
    if (i < rows.length) result.push(rows[i]!);
    start = i + 1;
  }
  return result;
}

export class WorkspaceQueue {
  constructor(private runtime: RuntimeStore) { runtime.db.exec(schema); }

  /** Rejoining after a pause starts at the current ticket, not at the
   * creation date. Adding siblings to an existing batch does not reset it. */
  ready(work: Work) {
    this.runtime.db.prepare(`INSERT INTO work_queue(work_id,scope_key,ticket)
      VALUES(?,?,(SELECT COALESCE(MAX(ticket),0) FROM work_queue WHERE scope_key=?))
      ON CONFLICT(work_id) DO UPDATE SET ticket=excluded.ticket,wave=0`)
      .run(work.id, work.scopeKey, work.scopeKey);
  }

  admitted(work: Work, active: RuntimeEvent[]) {
    if (!active.length) {
      this.runtime.db.prepare(`INSERT INTO work_queue(work_id,scope_key,ticket,wave)
        VALUES(?,?,(SELECT COALESCE(MAX(ticket),0)+1 FROM work_queue WHERE scope_key=?),1)
        ON CONFLICT(work_id) DO UPDATE SET ticket=excluded.ticket,wave=1`)
        .run(work.id, work.scopeKey, work.scopeKey);
    } else this.runtime.db.prepare('UPDATE work_queue SET wave=wave+1 WHERE work_id=?').run(work.id);
  }

  setPriority(work: Work, priority: WorkPriority, expectedVersion: number) {
    // Pre-upgrade works have no row and start at normal/version zero.
    this.runtime.db.prepare(`INSERT OR IGNORE INTO work_queue(work_id,scope_key,ticket)
      VALUES(?,?,(SELECT COALESCE(MAX(ticket),0) FROM work_queue WHERE scope_key=?))`).run(work.id, work.scopeKey, work.scopeKey);
    const saved = this.runtime.db.prepare(`UPDATE work_queue SET priority=?,version=version+1
      WHERE work_id=? AND scope_key=? AND version=?`).run(priority, work.id, work.scopeKey, expectedVersion);
    if (!saved.changes) throw new AppError('priority_conflict', 'Work priority changed; refresh the queue first', 409);
  }

  private pending(scopeKey: string): Entry[] {
    // Use the server's run binding, never the client-supplied event payload.
    // Sort lightweight metadata before reading even one potentially large body.
    return this.runtime.db.prepare(`SELECT e.id,r.work_id,r.revision,q.priority,q.ticket,q.wave
      FROM runtime_events e LEFT JOIN work_runs r ON e.source='workspace' AND r.event_id=e.id
      LEFT JOIN work_queue q ON q.work_id=r.work_id AND q.scope_key=e.scope_key
      WHERE ${claimableEvent} ORDER BY e.created_at,e.rowid`).all(scopeKey, 1).map(row => ({
        id: String(row.id), workId: row.work_id ? String(row.work_id) : undefined, revision: Number(row.revision),
        priority: (row.priority ?? 'normal') as WorkPriority, ticket: Number(row.ticket), wave: Number(row.wave),
      }));
  }

  order(scopeKey: string, active: RuntimeEvent[]) {
    const group = active[0]?.runGroup;
    if (active.length && !group) return [];
    const pending = this.pending(scopeKey);
    if (!group) return ranked(pending).map(item => item.id);
    const same = pending.filter(item => `${item.workId}:${item.revision}` === group);
    // Fill the first wave as the immutable base is acknowledged. Once a
    // member finishes, drain instead of endlessly backfilling ahead of peers.
    if (same.length < pending.length && (same[0]?.wave ?? 0) > active.length) return [];
    return same.map(item => item.id);
  }

  snapshot(scopeKey: string) {
    const positions = new Map<string, number>();
    const active = new Set(this.runtime.db.prepare(`SELECT DISTINCT r.work_id FROM runtime_events e
      LEFT JOIN work_runs r ON r.event_id=e.id WHERE e.scope_key=? AND e.status='running'`).all(scopeKey).map(row => String(row.work_id)));
    for (const row of ranked(this.pending(scopeKey))) {
      if (row.workId && !active.has(row.workId) && !positions.has(row.workId)) positions.set(row.workId, positions.size + 1);
    }
    const settings = this.runtime.db.prepare('SELECT priority,version FROM work_queue WHERE work_id=? AND scope_key=?');
    return (id: string) => {
      const row = settings.get(id, scopeKey);
      return { priority: (row?.priority ?? 'normal') as WorkPriority, version: Number(row?.version ?? 0),
        running: active.has(id), busy: active.size > 0, position: positions.get(id), waiting: positions.size };
    };
  }
}
