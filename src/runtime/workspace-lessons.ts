import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../shared/protocol.js';
import { workIdSchema, workItemIdSchema, type Work, type WorkRun, type WorkTask } from '../shared/workspace.js';
import type { RuntimeStore } from './store.js';
import type { ScopeBinding } from './types.js';
import { evidenceMatchesCheck } from './workspace-graph.js';

const lifetime = 90 * 86400000;
const maxActive = 32;
const maxHints = 3;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const kind = z.enum(['project', 'repair', 'environment']);
const note = z.string().trim().min(1).max(500).refine(value => !value.includes('\0') && Buffer.byteLength(value) <= 1200,
  'A project note must fit 1200 UTF-8 bytes');
export const saveLessonSchema = z.object({
  requestKey: workIdSchema, expectedRevision: z.number().int().positive(), deliveryRunId: workIdSchema,
  conditionId: workItemIdSchema, kind, note,
}).strict();
type LessonInput = z.infer<typeof saveLessonSchema>;
type Condition = Work['acceptanceConditions'][number];
export type LessonHint = Pick<LessonInput, 'kind' | 'note' | 'conditionId'>;

// These rows are deliberately separate from model-writable notes, public
// work receipts and revision snapshots returned to work-scoped clients.
const schema = `
CREATE TABLE IF NOT EXISTS work_lesson_bindings (
  work_id TEXT NOT NULL REFERENCES works(id), revision INTEGER NOT NULL, binding TEXT NOT NULL,
  selected TEXT CHECK(selected IS NULL OR json_valid(selected)), PRIMARY KEY(work_id,revision)
);
CREATE TABLE IF NOT EXISTS project_lessons (
  id TEXT PRIMARY KEY, binding TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES works(id),
  revision INTEGER NOT NULL, run_id TEXT NOT NULL REFERENCES work_runs(event_id), condition_id TEXT NOT NULL,
  match_key TEXT NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS project_lessons_active ON project_lessons(binding,revoked_at,created_at DESC);`;

function binding(scope?: ScopeBinding) {
  if (!scope?.enabled || !scope.rootHash || scope.permissionRevision === undefined) return;
  return digest([scope.scopeKey, scope.deviceId, scope.projectId, scope.rootHash, scope.permissionRevision,
    scope.updatedAt, scope.allowWrites, scope.allowGit, scope.allowExecution, scope.worktreeOnly]);
}

function matchKey(condition: Condition) {
  if (condition.verification === 'command' && condition.command) return digest(['command', condition.command.executable, condition.command.args]);
  if (condition.verification === 'artifact' && condition.artifactPath) return digest(['file', condition.artifactPath]);
}

/** A note is operator commentary about a check, not a certified assertion
 * about its contents. Only a real, bound final receipt can be its source. */
function eligible(work: Work, run?: WorkRun) {
  const delivery = work.delivery, output = work.published;
  if (work.status !== 'completed' || !delivery || !output || !run || run.eventId !== delivery.runId
    || run.workId !== work.id || run.taskId !== delivery.taskId || run.revision !== work.revision
    || run.status !== 'finished' || run.outcome !== 'completed' || !run.verified
    || run.output?.commitOid !== output.commitOid || run.output.treeOid !== output.treeOid
    || run.output.manifestDigest !== output.manifestDigest || delivery.treeOid !== output.treeOid
    || delivery.manifestDigest !== output.manifestDigest) return [];
  const evidence = work.evidence.filter(item => item.revision === work.revision && item.runId === run.eventId
    && item.taskId === run.taskId && item.treeOid === output.treeOid && item.manifestDigest === output.manifestDigest
    && (item.kind !== 'file' || work.artifacts.some(file => file.revision === work.revision && file.taskId === run.taskId
      && file.published && file.bytes > 0 && file.path === item.path && file.sha256 === item.sha256)));
  return work.acceptanceConditions.filter(check => matchKey(check) && evidence.some(item => evidenceMatchesCheck(check, item)));
}

export class WorkspaceLessons {
  constructor(private runtime: RuntimeStore) { runtime.db.exec(schema); }

  private current(work: Work) {
    const key = binding(this.runtime.getScope(work.scopeKey));
    if (!key) return;
    const row = this.runtime.db.prepare(`SELECT b.selected FROM work_lesson_bindings b
      JOIN works w ON w.id=b.work_id AND w.revision=b.revision
      WHERE b.work_id=? AND b.revision=? AND b.binding=?`)
      .get(work.id, work.revision, key);
    if (!row) return;
    return { key, selected: row.selected ? JSON.parse(row.selected as string) as string[] : undefined };
  }

  private active(key: string) {
    // New source requirements retire old advice, even if its previous
    // artifact is still available for inspection. Do not expose raw proofs.
    return this.runtime.db.prepare(`SELECT l.id,l.work_id,l.revision,l.condition_id,l.kind,l.note,l.match_key,l.expires_at,json_extract(w.data,'$.title') AS source_title
      FROM project_lessons l JOIN works w ON w.id=l.work_id AND w.revision=l.revision
      WHERE l.binding=? AND l.revoked_at IS NULL AND l.expires_at>?
        AND json_extract(w.data,'$.status')='completed' AND json_extract(w.data,'$.delivery.runId')=l.run_id
      ORDER BY l.created_at DESC,l.rowid DESC LIMIT ?`).all(key, Date.now(), maxActive)
      .map(row => ({ id: String(row.id), sourceId: String(row.work_id), revision: Number(row.revision), conditionId: String(row.condition_id),
        sourceTitle: String(row.source_title), kind: kind.parse(row.kind), note: note.parse(row.note), match: String(row.match_key), expiresAt: Number(row.expires_at) }));
  }

  /** Freeze eligible IDs at creation, not the note text. Later additions
   * cannot silently enter an accepted work; revocation is checked at dispatch. */
  bind(work: Work, optIn: boolean) {
    const key = binding(this.runtime.getScope(work.scopeKey));
    if (!key) {
      if (optIn) throw new AppError('scope_reconfirmation', 'Reconfirm this project before sharing notes', 409);
      return;
    }
    let selected: string[] | undefined;
    if (optIn) {
      const checks = new Set(work.acceptanceConditions.map(matchKey).filter(Boolean));
      if (!checks.size) throw new AppError('lesson_check_required', 'Bind an exact command or file path to match prior notes', 409);
      selected = this.active(key).filter(item => checks.has(item.match)).map(item => item.id);
    }
    this.runtime.db.prepare('INSERT INTO work_lesson_bindings VALUES(?,?,?,?)')
      .run(work.id, work.revision, key, selected ? JSON.stringify(selected) : null);
  }

  clearSelection(work: Work) {
    this.runtime.db.prepare('UPDATE work_lesson_bindings SET selected=NULL WHERE work_id=? AND revision=?')
      .run(work.id, work.revision);
  }

  inspect(work: Work, run?: WorkRun) {
    const current = this.current(work);
    if (!current) return;
    const entries = this.active(current.key).map(({ match, ...entry }) => ({ ...entry, selected: current.selected?.includes(entry.id) ?? false }));
    return { enabled: !!current.selected, eligible: eligible(work, run).map(item => item.id), entries };
  }

  save(work: Work, run: WorkRun | undefined, input: LessonInput) {
    const current = this.current(work);
    const check = eligible(work, run).find(item => item.id === input.conditionId);
    if (!current || input.expectedRevision !== work.revision || input.deliveryRunId !== run?.eventId || !check) {
      throw new AppError('lesson_source_changed', 'A current, verified final check is required', 409);
    }
    const key = current.key, match = matchKey(check)!;
    const previous = this.runtime.db.prepare('SELECT * FROM project_lessons WHERE id=?').get(input.requestKey);
    if (previous) {
      if (previous.binding !== key || previous.work_id !== work.id || previous.revision !== work.revision
        || previous.run_id !== run.eventId || previous.condition_id !== check.id || previous.kind !== input.kind || previous.note !== input.note) {
        throw new AppError('dedupe_conflict', 'Note request key is already in use', 409);
      }
      return { id: input.requestKey, inserted: false, active: previous.revoked_at === null && Number(previous.expires_at) > Date.now() };
    }
    const active = this.active(key);
    if (active.some(item => item.kind === input.kind && item.match === match && item.note === input.note)) {
      throw new AppError('lesson_duplicate', 'This project note is already active', 409);
    }
    if (active.length >= maxActive) throw new AppError('lesson_limit', 'Revoke an old note before saving another', 409);
    const now = Date.now();
    this.runtime.db.prepare('INSERT INTO project_lessons VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)')
      .run(input.requestKey, key, work.id, work.revision, run.eventId, check.id, match, input.kind, input.note, now, now + lifetime);
    return { id: input.requestKey, inserted: true, active: true };
  }

  revoke(work: Work, id: string) {
    const current = this.current(work);
    if (!current || !this.runtime.db.prepare('UPDATE project_lessons SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND binding=?')
      .run(Date.now(), id, current.key).changes) throw new AppError('lesson_not_found', 'Project note not found', 404);
    return { id, active: false };
  }

  hints(work: Work, task: WorkTask): LessonHint[] {
    // A composition repair can take over the final delivery task. Keep that
    // check independent too, even though its task kind is now "repair".
    if (task.attempts !== 1 || task.reviewFor || !['planning', 'implementation', 'integration', 'repair'].includes(task.kind)
      || work.delivery?.taskId === task.id && !work.delivery.direct) return [];
    const current = this.current(work);
    const selected = current?.selected;
    if (!current || !selected?.length) return [];
    const checks = new Map(work.acceptanceConditions.filter(item => task.kind === 'planning' || task.conditionIds.includes(item.id))
      .map(item => [matchKey(item), item.id]));
    return this.active(current.key).flatMap(item => {
      if (!selected.includes(item.id)) return [];
      const conditionId = checks.get(item.match);
      return conditionId ? [{ conditionId, kind: item.kind, note: item.note }] : [];
    }).slice(0, maxHints);
  }
}
