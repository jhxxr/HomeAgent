import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeStore } from './store.js';
import type { RuntimeEvent } from './types.js';
import { AppError } from '../shared/protocol.js';
import { stableJson } from './defer-hook.js';
import { workCreateSchema, workRevisionSchema, workResultSchema, type Work, type WorkCreate, type WorkRevision, type WorkResult, type WorkRun, type WorkTask, type WorkTaskInput } from '../shared/workspace.js';
import { workspaceGitSnapshotSchema, type WorkspaceGitReceipt } from '../shared/workspace-git.js';

const digest = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
export const workspaceSchema = `
CREATE TABLE IF NOT EXISTS works (
 id TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES runtime_scopes(scope_key), revision INTEGER NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data)), updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS works_scope ON works(scope_key,updated_at DESC);
CREATE TABLE IF NOT EXISTS work_operations (
 actor TEXT NOT NULL, request_key TEXT NOT NULL, input_hash TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES works(id),
 PRIMARY KEY(actor,request_key)
);
CREATE TABLE IF NOT EXISTS work_revisions (
 work_id TEXT NOT NULL REFERENCES works(id), revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
 PRIMARY KEY(work_id,revision)
);
CREATE TABLE IF NOT EXISTS work_runs (
 event_id TEXT PRIMARY KEY REFERENCES runtime_events(id), work_id TEXT NOT NULL REFERENCES works(id), revision INTEGER NOT NULL,
 task_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE INDEX IF NOT EXISTS work_runs_work ON work_runs(work_id,revision);
CREATE TABLE IF NOT EXISTS work_run_results (
 event_id TEXT PRIMARY KEY REFERENCES work_runs(event_id), data TEXT NOT NULL CHECK(json_valid(data))
);
CREATE TABLE IF NOT EXISTS work_artifacts (
 id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(id), revision INTEGER NOT NULL,
 content_base64 TEXT NOT NULL, UNIQUE(work_id,id)
);
`;
const tasks = (input: WorkTaskInput[]): WorkTask[] => input.map(item => ({ ...item, status: 'pending', attempts: 0, evidenceIds: [] }));

/** Work state and inbox events commit together. No process or model is kept alive while blocked. */
export class WorkspaceStore {
  constructor(readonly runtime: RuntimeStore) { runtime.db.exec(workspaceSchema); }
  get(id: string): Work | undefined {
    const row = this.runtime.db.prepare('SELECT data FROM works WHERE id=?').get(id);
    return row ? JSON.parse(row.data as string) : undefined;
  }
  require(id: string): Work {
    const work = this.get(id);
    if (!work) throw new AppError('work_not_found', 'Work not found', 404);
    return work;
  }
  list(scopeKey?: string): Work[] {
    const rows = scopeKey ? this.runtime.db.prepare('SELECT data FROM works WHERE scope_key=? ORDER BY updated_at DESC LIMIT 200').all(scopeKey)
      : this.runtime.db.prepare('SELECT data FROM works ORDER BY updated_at DESC LIMIT 1000').all();
    return rows.map(row => JSON.parse(row.data as string));
  }
  runs(workId: string): WorkRun[] {
    return this.runtime.db.prepare('SELECT data FROM work_runs WHERE work_id=? ORDER BY rowid DESC LIMIT 1000').all(workId).map(row => JSON.parse(row.data as string));
  }
  run(eventId: string): WorkRun | undefined {
    const row = this.runtime.db.prepare('SELECT data FROM work_runs WHERE event_id=?').get(eventId);
    return row ? JSON.parse(row.data as string) : undefined;
  }
  private saveRun(run: WorkRun) {
    this.runtime.db.prepare('INSERT INTO work_runs VALUES(?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET data=excluded.data')
      .run(run.eventId, run.workId, run.revision, run.taskId, JSON.stringify(run));
  }
  private save(work: Work) {
    work.updatedAt = Date.now();
    this.runtime.db.prepare('INSERT INTO works VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,data=excluded.data,updated_at=excluded.updated_at')
      .run(work.id, work.scopeKey, work.revision, JSON.stringify(work), work.updatedAt);
  }
  private record(work: Work, kind: string, text: string, source = 'HomeAgent') {
    work.history.push({ id: randomUUID(), at: Date.now(), kind, text, source, revision: work.revision });
  }
  private revision(work: Work, expected: number) {
    if (work.revision !== expected) throw new AppError('revision_conflict', 'Requirements changed; read the current work before continuing', 409);
  }
  private validatePlan(input: { tasks: Array<Pick<WorkTaskInput, 'id' | 'dependsOn' | 'conditionIds' | 'harness'>>; acceptanceConditions: WorkCreate['acceptanceConditions']; preferences: WorkCreate['preferences'] }) {
    const ids = new Set(input.tasks.map(task => task.id)), conditions = new Set(input.acceptanceConditions.map(condition => condition.id));
    if (ids.size !== input.tasks.length || conditions.size !== input.acceptanceConditions.length) throw new AppError('invalid_plan', 'Module and condition IDs must be unique');
    for (const task of input.tasks) {
      if (task.dependsOn.some(id => !ids.has(id) || id === task.id) || task.conditionIds.some(id => !conditions.has(id)) || task.harness && !input.preferences.allowedHarnesses.includes(task.harness)) throw new AppError('invalid_plan', 'Module dependency, condition or engine is outside this plan');
    }
    const visited = new Set<string>(), stack = new Set<string>();
    const visit = (id: string) => {
      if (stack.has(id)) throw new AppError('invalid_plan', 'Module dependencies contain a cycle');
      if (visited.has(id)) return;
      stack.add(id); for (const dep of input.tasks.find(task => task.id === id)!.dependsOn) visit(dep);
      stack.delete(id); visited.add(id);
    };
    for (const id of ids) visit(id);
    for (const id of conditions) if (!input.tasks.some(task => task.conditionIds.includes(id))) throw new AppError('invalid_plan', `Acceptance condition ${id} must belong to a module`);
  }
  private operation(actor: string, key: string, input: unknown, action: () => Work) {
    return this.runtime.transaction(() => {
      const inputHash = digest(input), row = this.runtime.db.prepare('SELECT * FROM work_operations WHERE actor=? AND request_key=?').get(actor, key);
      if (row) {
        if (row.input_hash !== inputHash) throw new AppError('dedupe_conflict', 'Request key was used for different work instructions', 409);
        return { work: this.require(row.work_id as string), inserted: false };
      }
      const work = action();
      this.save(work);
      this.runtime.db.prepare('INSERT INTO work_operations VALUES(?,?,?,?)').run(actor, key, inputHash, work.id);
      return { work, inserted: true };
    });
  }
  private saveRevision(work: Work) {
    const { history, artifacts, evidence, usage, ...spec } = work;
    this.runtime.db.prepare('INSERT INTO work_revisions VALUES(?,?,?)').run(work.id, work.revision, JSON.stringify(spec));
  }
  create(raw: WorkCreate, actor: string) {
    const input = workCreateSchema.parse(raw);
    return this.operation(actor, input.requestKey, { kind: 'create', input }, () => {
      if (input.tasks.some(task => task.id.startsWith('__'))) throw new AppError('invalid_plan', 'Module IDs beginning with __ are reserved for trusted delivery stages');
      this.validatePlan(input);
      const now = Date.now(), id = randomUUID();
      const session = this.runtime.createSession(input.scopeKey);
      const work: Work = { id, scopeKey: input.scopeKey, title: input.title, goal: input.goal, plan: input.plan, constraints: input.constraints, materials: input.materials,
        revision: 1, revisions: [{ number: 1, request: input.goal, source: actor, createdAt: now }], acceptanceConditions: input.acceptanceConditions,
        tasks: tasks(input.tasks), decisions: input.decisions.map((decision, index) => ({ ...decision, id: randomUUID(), key: `handoff_${index}`, revision: 1, options: [], taskIds: [], source: actor, answeredAt: now })),
        artifacts: [], evidence: [], preferences: input.preferences, status: 'accepted', usage: { runs: 0, wallTimeMs: 0 }, sessionId: session.id,
        acceptedAt: now, updatedAt: now, history: [] };
      this.record(work, 'accepted', 'Plan and materials saved; local execution is queued independently of this client.', actor);
      this.save(work); this.saveRevision(work); this.advance(work); return work;
    });
  }
  revise(id: string, raw: WorkRevision, actor: string) {
    const input = workRevisionSchema.parse(raw);
    return this.operation(actor, input.requestKey, { kind: 'revise', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      if (work.revisions.length >= 100) throw new AppError('revision_limit', 'This work reached its retained revision limit', 409);
      if (input.locator?.artifactId && !work.artifacts.some(item => item.id === input.locator!.artifactId)) throw new AppError('artifact_not_found', 'Revision target is not an artifact of this work', 404);
      // A revision is durable now; an older active executor may settle, but its result cannot advance this revision.
      this.supersede(work);
      work.revision++; work.plan = input.plan ?? work.plan; work.constraints = input.constraints ?? work.constraints;
      work.acceptanceConditions = input.acceptanceConditions ?? work.acceptanceConditions;
      work.preferences = input.preferences ?? work.preferences;
      const retainedTasks = work.tasks.filter(task => task.kind !== 'delivery' && task.kind !== 'repair' && !task.id.startsWith('peer_') && !task.id.startsWith('integrate_'));
      work.tasks = tasks(input.tasks ?? retainedTasks.map(({ id: taskId, title, instructions, kind, dependsOn, conditionIds, harness }) => ({ id: taskId, title, instructions, kind: kind as WorkTaskInput['kind'], dependsOn, conditionIds, harness })));
      if (work.tasks.some(task => task.id.startsWith('__'))) throw new AppError('invalid_plan', 'Reserved delivery stage ID');
      work.nextBaseCommit = work.published?.commitOid ?? work.initialBase?.commitOid;
      work.base = undefined; work.outputs = {}; work.delivery = undefined;
      this.validatePlan(work);
      work.revisions.push({ number: work.revision, request: input.request, source: actor, createdAt: Date.now(), ...(input.locator ? { locator: input.locator } : {}) });
      work.deliveredAt = undefined; work.status = 'accepted';
      this.record(work, 'revised', input.request, actor); this.saveRevision(work); this.advance(work); return work;
    });
  }
  answer(id: string, decisionId: string, input: { expectedRevision: number; requestKey: string; answer: string }, actor: string) {
    return this.operation(actor, input.requestKey, { kind: 'answer', id, decisionId, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      const decision = work.decisions.find(item => item.id === decisionId && item.revision === work.revision);
      if (!decision) throw new AppError('decision_not_found', 'Current work decision not found', 404);
      if (decision.answer) throw new AppError('decision_resolved', 'Decision already answered; append a requirements revision to change it', 409);
      decision.answer = input.answer; decision.source = actor; decision.answeredAt = Date.now();
      for (const task of work.tasks) if (task.status === 'blocked' && decision.taskIds.includes(task.id) && !work.decisions.some(other => other.revision === work.revision && !other.answer && other.taskIds.includes(task.id))) task.status = 'pending';
      this.record(work, 'decision_answered', `${decision.question}\n${input.answer}`, actor); this.advance(work); return work;
    });
  }
  resume(id: string, input: { expectedRevision: number; requestKey: string; evidence: string; taskIds: string[] }, actor: string) {
    return this.operation(actor, input.requestKey, { kind: 'resume', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      const fingerprint = digest(input.evidence);
      for (const taskId of input.taskIds) {
        const task = work.tasks.find(item => item.id === taskId);
        if (!task || task.status !== 'stalled') throw new AppError('resume_conflict', 'Only stalled modules may resume with new evidence', 409);
        if (work.history.some(item => item.kind === `resume:${taskId}:${fingerprint}`)) throw new AppError('no_new_evidence', 'This evidence already failed to make progress; save a changed repair approach', 409);
        task.status = 'pending';
        this.record(work, `resume:${taskId}:${fingerprint}`, input.evidence, actor);
      }
      this.advance(work); return work;
    });
  }
  private supersede(work: Work) {
    for (const run of this.runs(work.id).filter(item => item.status === 'queued' || item.status === 'running')) {
      const event = this.runtime.getEvent(run.eventId);
      if (event?.status === 'pending') this.runtime.markEvent(event.id, 'done', 'Superseded by new requirements');
      run.status = 'superseded'; this.saveRun(run);
    }
  }
  /** Queue roots after the first immutable base ACK; dependencies consume immutable branch outputs. */
  private advance(work: Work) {
    const live = this.runs(work.id).filter(run => run.revision === work.revision && ['queued', 'running'].includes(run.status));
    const delivery = work.delivery && work.tasks.find(task => task.id === work.delivery!.taskId);
    if (delivery?.status === 'verified' && work.published && !work.decisions.some(item => item.revision === work.revision && !item.answer)
      && work.acceptanceConditions.every(condition => this.covered(work, condition.id, delivery.id, work.published!.treeOid, work.published!.manifestDigest)) && work.artifacts.some(item => item.revision === work.revision && item.published)) {
      if (work.status !== 'completed') this.record(work, 'completed', 'Combined delivery tree, final artifact and every acceptance condition have recorded verification evidence.');
      work.status = 'completed'; return;
    }
    if (!live.some(run => run.status === 'running') && (work.usage.runs >= work.preferences.maxRuns || work.usage.wallTimeMs >= work.preferences.maxWallTimeMs)) {
      for (const run of live) {
        if (this.runtime.getEvent(run.eventId)?.status === 'pending') this.runtime.markEvent(run.eventId, 'done', 'Saved execution budget exhausted');
        run.status = 'finished'; run.outcome = 'budget_exhausted'; run.finishedAt = Date.now(); this.saveRun(run);
        const task = work.tasks.find(item => item.id === run.taskId);
        if (task) { task.status = 'stalled'; task.lastFailure = 'Saved execution budget exhausted'; task.resumeCondition = 'Increase the explicit work budget'; }
      }
      if (work.status !== 'budget_exhausted') this.record(work, 'budget_exhausted', 'Execution budget exhausted. Increase the saved budget in a revision before starting further runs.');
      work.status = 'budget_exhausted'; return;
    }
    if (!work.delivery && work.tasks.every(task => task.status === 'verified') && work.base) {
      const sources = work.tasks.filter(task => !work.tasks.some(other => other.dependsOn.includes(task.id))).map(task => task.id);
      const final: WorkTask = { id: '__delivery', title: 'Deliver and verify the combined result', kind: 'delivery', instructions: 'Compose every selected module output. Review and verify the actual combined files against all acceptance conditions. Capture the usable final artifact from this tree. Branch-local evidence is insufficient for final delivery.', dependsOn: sources, conditionIds: work.acceptanceConditions.map(item => item.id), status: 'pending', attempts: 0, evidenceIds: [] };
      work.tasks.push(final); work.delivery = { taskId: final.id, sourceTaskIds: sources };
      this.record(work, 'delivery_planned', 'All modules returned; combined delivery and final verification queued.');
    }
    const cap = work.base ? work.preferences.maxConcurrentTasks ?? 2 : 1;
    let slots = Math.max(0, Math.min(cap - live.length, work.preferences.maxRuns - work.usage.runs - live.filter(run => run.status === 'queued').length));
    for (const task of work.tasks) {
      if (!slots || task.status !== 'pending' || !task.dependsOn.every(id => work.tasks.some(dep => dep.id === id && dep.status === 'verified') && !!work.outputs?.[id])
        || work.decisions.some(decision => decision.revision === work.revision && !decision.answer && decision.taskIds.includes(task.id))) continue;
      const session = task.ownerSessionId ? this.runtime.getSession(task.ownerSessionId)! : this.runtime.createSession(work.scopeKey);
      task.ownerSessionId = session.id;
      const receipt = this.runtime.enqueueEvent({ scopeKey: work.scopeKey, sessionId: session.id, source: 'workspace', dedupeKey: `${work.id}:${work.revision}:${task.id}:${task.attempts + 1}`,
        payload: { text: `Execute saved work ${work.id} revision ${work.revision}, module ${task.id}.`, workId: work.id, revision: work.revision, taskId: task.id, ...(task.harness || work.preferences.preferredHarness ? { harness: task.harness ?? work.preferences.preferredHarness } : {}) } });
      task.status = 'queued'; task.runId = receipt.event.id;
      this.saveRun({ eventId: receipt.event.id, workId: work.id, revision: work.revision, taskId: task.id, sessionId: session.id, executionId: receipt.event.id, status: 'queued' });
      this.record(work, 'module_queued', `${task.title} queued in its registered isolated worktree.`); slots--;
    }
    if (this.runs(work.id).some(run => run.revision === work.revision && ['queued', 'running'].includes(run.status))) work.status = work.executedAt ? 'running' : 'accepted';
    else work.status = work.tasks.some(task => task.status === 'blocked') ? 'blocked' : 'stalled';
  }
  pinBase(eventId: string, raw: WorkspaceGitReceipt) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId); if (!run || run.status !== 'running') return;
      const work = this.require(run.workId); if (work.revision !== run.revision) return;
      const base = workspaceGitSnapshotSchema.parse(raw), manifest = base.manifest;
      if (manifest.workId !== work.id || manifest.revision !== work.revision || manifest.kind !== 'base' || work.nextBaseCommit && (manifest.base as { commitOid?: string } | undefined)?.commitOid !== work.nextBaseCommit) throw new AppError('work_base_binding', 'Pinned base does not match the assigned work revision', 409);
      if (work.base && (work.base.commitOid !== base.commitOid || work.base.manifestDigest !== base.manifestDigest)) throw new AppError('work_base_changed', 'Work revision already has a different immutable base', 409);
      if (!work.base) {
        work.base = base; work.initialBase ??= base;
        this.record(work, 'base_pinned', `Pinned immutable base ${base.commitOid}.`); this.advance(work); this.save(work);
      }
    });
  }
  /** Atomic classification, hourly reservation and work budget admission inside the inbox claim transaction. */
  admit(event: RuntimeEvent, active: RuntimeEvent[], options: { parallel: boolean; maxRunsPerHour: number; timeoutMs: number }): string | null | false {
    if (event.source === 'approval' && typeof event.payload.deferredId === 'string') {
      const call = this.runtime.getDeferred(event.payload.deferredId), originId = call?.preview.eventId;
      if (typeof originId === 'string' && this.runtime.getEvent(originId)?.status === 'running') return false;
    }
    const run = this.bindApproval(event);
    if (!run) {
      if (event.source === 'workspace' || active.length) return false;
      return this.runtime.reserveRun(event.scopeKey, options.maxRunsPerHour) ? null : false;
    }
    const work = this.require(run.workId), task = work.tasks.find(task => task.id === run.taskId);
    if (run.status !== 'queued' || run.revision !== work.revision || !task || task.runId !== event.id || task.status !== 'queued' || run.sessionId !== event.sessionId) {
      this.runtime.markEvent(event.id, 'done', 'Obsolete or stopped work assignment'); return false;
    }
    const group = options.parallel ? `${work.id}:${work.revision}` : null, cap = options.parallel ? work.preferences.maxConcurrentTasks ?? 2 : 1;
    if (active.some(item => !group || item.runGroup !== group) || active.length >= cap || active.some(item => item.sessionId === event.sessionId)) return false;
    if (!task.dependsOn.every(id => work.tasks.some(dep => dep.id === id && dep.status === 'verified') && !!work.outputs?.[id]) || work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id))) return false;
    const reserved = this.runs(work.id).filter(item => this.runtime.getEvent(item.eventId)?.status === 'running').reduce((sum, item) => sum + (item.reservedWallTimeMs ?? 0), 0);
    const remaining = work.preferences.maxWallTimeMs - work.usage.wallTimeMs - reserved;
    if (remaining < 1000 || work.usage.runs >= work.preferences.maxRuns) {
      if (!active.length) { task.status = 'stalled'; task.lastFailure = 'Saved execution budget exhausted'; task.resumeCondition = 'Increase the explicit work budget'; run.status = 'finished'; run.outcome = 'budget_exhausted'; this.saveRun(run); this.runtime.markEvent(event.id, 'done', task.lastFailure); this.advance(work); this.save(work); }
      return false;
    }
    if (!this.runtime.reserveRun(event.scopeKey, options.maxRunsPerHour)) return false;
    const reservation = Math.max(1000, Math.min(options.timeoutMs, Math.floor(remaining / Math.max(1, cap - active.length))));
    this.start(event, reservation);
    return group;
  }
  /** Approval routing comes only from the immutable origin record, never a caller-supplied work ID. */
  bindApproval(event: RuntimeEvent): WorkRun | undefined {
    if (event.source !== 'approval' || typeof event.payload.deferredId !== 'string') return this.run(event.id);
    const existing = this.run(event.id); if (existing) return existing;
    const call = this.runtime.getDeferred(event.payload.deferredId);
    const origin = typeof call?.preview.eventId === 'string' ? this.run(call.preview.eventId) : undefined;
    if (!origin) return;
    return this.runtime.transaction(() => {
      const work = this.require(origin.workId), task = work.tasks.find(item => item.id === origin.taskId);
      const current = work.revision === origin.revision && !!task && task.status === 'blocked' && task.runId === origin.eventId && call?.sessionId === event.sessionId;
      const run: WorkRun = { eventId: event.id, workId: work.id, revision: origin.revision, taskId: origin.taskId, sessionId: event.sessionId ?? undefined, executionId: origin.executionId ?? origin.eventId, status: current ? 'queued' : 'superseded' };
      if (current) { task!.status = 'queued'; task!.runId = event.id; }
      this.saveRun(run); this.save(work); return run;
    });
  }
  private covered(work: Work, id: string, taskId?: string, treeOid?: string, manifestDigest?: string, runId?: string) {
    const condition = work.acceptanceConditions.find(item => item.id === id);
    return work.evidence.some(item => item.revision === work.revision && item.passed && item.conditionIds.includes(id) && (!taskId || item.taskId === taskId) && (!treeOid || item.treeOid === treeOid)
      && (!manifestDigest || item.manifestDigest === manifestDigest) && (!runId || item.runId === runId)
      && (condition?.verification === 'artifact' ? item.kind === 'file' && (!condition.artifactPath || item.path === condition.artifactPath)
        : item.kind === 'command' && (!condition?.command || !!item.command && item.command.executable === condition.command.executable && stableJson(item.command.args) === stableJson(condition.command.args))));
  }
  start(event: RuntimeEvent, reservationMs?: number): { work: Work; task: WorkTask } | undefined {
    return this.runtime.transaction(() => {
      const run = this.run(event.id);
      if (!run || !['queued', 'running'].includes(run.status)) return;
      const work = this.require(run.workId);
      if (run.revision !== work.revision) { run.status = 'superseded'; this.saveRun(run); return; }
      const task = work.tasks.find(item => item.id === run.taskId && item.runId === event.id && ['queued', 'running'].includes(item.status));
      if (!task || run.sessionId !== event.sessionId || task.ownerSessionId !== event.sessionId || work.scopeKey !== event.scopeKey) return;
      if (run.status === 'running') return { work, task };
      if (work.usage.runs >= work.preferences.maxRuns || work.usage.wallTimeMs >= work.preferences.maxWallTimeMs) return;
      run.status = 'running'; run.startedAt = Date.now(); run.reservedWallTimeMs = reservationMs ?? Math.max(1000, work.preferences.maxWallTimeMs - work.usage.wallTimeMs);
      task.status = 'running'; task.attempts++;
      const session = this.runtime.getSession(task.ownerSessionId)!;
      this.runtime.saveSession({ ...session, status: 'running', updatedAt: Date.now() });
      work.usage.runs++; work.executedAt ??= Date.now(); work.status = 'running';
      this.record(work, 'module_started', `${task.title} started with a reserved execution budget.`); this.saveRun(run); this.save(work);
      return { work, task };
    });
  }
  finish(eventId: string, raw: WorkResult | undefined, outcome: string, error?: string, rawOutput?: WorkspaceGitReceipt, conflict?: Record<string, unknown>) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId); if (!run) return;
      if (run.status === 'finished' && !run.resultDigest) return this.require(run.workId);
      const result = raw ? workResultSchema.parse(raw) : undefined;
      const output = rawOutput ? workspaceGitSnapshotSchema.parse(rawOutput) : undefined;
      const resultDigest = digest({ result, outcome, error, output, conflict });
      if (run.resultDigest) {
        if (run.resultDigest !== resultDigest) throw new AppError('result_conflict', 'Run already settled with a different result', 409);
        return this.require(run.workId);
      }
      const work = this.require(run.workId), now = Date.now();
      if (result && (result.workId !== work.id || result.revision !== run.revision || result.taskId !== run.taskId)) throw new AppError('result_binding', 'Result does not belong to its assigned work revision', 409);
      this.runtime.db.prepare('INSERT INTO work_run_results VALUES(?,?)').run(eventId, JSON.stringify({ result, outcome, error, output, conflict }));
      const charged = run.startedAt ? Math.max(0, now - run.startedAt) : 0;
      // A lost/cancelled executor may have spent its whole reservation before the receipt vanished.
      const uncertain = outcome === 'cancelled' || outcome === 'failed' && !result && !conflict;
      work.usage.wallTimeMs += uncertain ? Math.max(charged, run.reservedWallTimeMs ?? 0) : charged;
      run.resultDigest = resultDigest; run.finishedAt = now; run.outcome = outcome; run.reservedWallTimeMs = 0;
      if (run.revision !== work.revision || run.status === 'superseded') {
        run.status = 'superseded'; this.saveRun(run); this.record(work, 'obsolete_result', `Revision ${run.revision} result retained on its run; it cannot satisfy current acceptance conditions.`); this.advance(work); this.save(work); return work;
      }
      if (run.status !== 'running') throw new AppError('result_state', 'Only an admitted active module may report results', 409);
      const task = work.tasks.find(item => item.id === run.taskId)!;
      if (outcome === 'deferred') {
        // The immutable approval resume keeps the same module and work identity.
        run.status = 'finished'; task.status = 'blocked'; task.resumeCondition = 'Resolve the pending tool approval';
      } else {
        run.status = 'finished';
        if (outcome === 'completed' && result) {
          if (result.status === 'completed') {
            const manifest = output?.manifest;
            const boundBase = manifest?.base as { commitOid?: string; manifestDigest?: string } | undefined;
            if (!output || manifest?.workId !== work.id || manifest.revision !== work.revision || manifest.taskId !== task.id || manifest.executionId !== (run.executionId ?? run.eventId) || manifest.kind !== 'task'
              || !work.base || boundBase?.commitOid !== work.base.commitOid || boundBase.manifestDigest !== work.base.manifestDigest
              || task.kind === 'repair' && stableJson(manifest.resolution) !== stableJson(task.repair)) throw new AppError('work_output_binding', 'Completed module requires its trusted Runner tree and manifest receipt on the assigned immutable base', 409);
            run.output = output;
          }
          this.applyResult(work, task, run, result);
          if (task.status === 'verified' && output) {
            (work.outputs ??= {})[task.id] = output;
            if (task.kind === 'repair' && task.repairFor) {
              const target = work.tasks.find(item => item.id === task.repairFor);
              if (target) { target.status = 'verified'; work.outputs[target.id] = output; }
            }
            if (work.delivery?.taskId === task.id) {
              work.published = output; work.delivery.treeOid = output.treeOid; work.delivery.manifestDigest = output.manifestDigest;
              work.artifactReadyAt = now;
            }
          }
        } else if (conflict && task.kind !== 'repair' && work.tasks.filter(item => item.kind === 'repair').length < 2) {
          const id = `__repair_${digest([task.id, conflict]).slice(0, 16)}`;
          const repair: WorkTask = { id, title: `Resolve integration of ${task.title}`, kind: 'repair', repair: conflict, repairFor: task.id,
            instructions: `Resolve the recorded composition conflict and complete the original assigned stage: ${task.instructions}\nUse immutable input snapshots and existing gated tools. Preserve every disjoint input edit; do not choose a side without checking plan and decisions. Verify the repaired combined files and return the required artifacts.`,
            dependsOn: [...task.dependsOn], conditionIds: [...task.conditionIds], status: 'pending', attempts: 0, evidenceIds: [] };
          task.status = 'blocked'; task.resumeCondition = 'Await the bounded integration repair'; work.tasks.push(repair);
          if (work.delivery?.taskId === task.id) work.delivery.taskId = id;
          this.record(work, 'integration_conflict', `Inputs preserved; bounded repair ${id} queued.`);
        } else this.stall(work, task, error ?? result?.failure?.reason ?? 'Local executor returned no successful structured work report. Inspect its saved tree and evidence before retrying.', result?.failure?.resumeCondition ?? 'Provide new failure evidence or repair the local work protocol');
      }
      this.saveRun(run); this.advance(work); this.save(work); return work;
    });
  }
  private stall(work: Work, task: WorkTask, reason: string, resumeCondition: string, fingerprint = digest(reason)) {
    task.status = 'stalled'; task.lastFailure = reason; task.failureFingerprint = fingerprint; task.resumeCondition = resumeCondition;
    this.record(work, 'module_stalled', `${task.title}: ${reason}\nResume when: ${resumeCondition}`);
  }
  private applyResult(work: Work, task: WorkTask, run: WorkRun, result: WorkResult) {
    const now = Date.now(), allowed = new Set(task.conditionIds), captured: Work['artifacts'] = [];
    if (new Set(result.evidence.map(item => item.id)).size !== result.evidence.length || new Set(result.artifacts.map(item => item.path)).size !== result.artifacts.length) throw new AppError('result_references', 'Report evidence IDs and artifact paths must be unique', 409);
    if (result.evidence.some(item => item.conditionIds.some(id => !allowed.has(id))) || result.questions.some(item => item.taskIds.some(id => !work.tasks.some(task => task.id === id)))) throw new AppError('result_references', 'Report refers to unknown conditions or modules', 409);
    for (const snapshot of result.artifacts) {
      const bytes = Buffer.from(snapshot.contentBase64, 'base64');
      if (bytes.length !== snapshot.bytes || createHash('sha256').update(bytes).digest('hex') !== snapshot.sha256) throw new AppError('artifact_integrity', 'Artifact snapshot failed its size or digest check', 409);
      const id = randomUUID(), { contentBase64, ...meta } = snapshot;
      this.runtime.db.prepare('INSERT INTO work_artifacts VALUES(?,?,?,?)').run(id, work.id, work.revision, contentBase64);
      const artifact = { ...meta, id, workId: work.id, taskId: task.id, revision: work.revision, createdAt: now, published: false };
      work.artifacts.push(artifact); captured.push(artifact);
    }
    for (const item of result.evidence) {
      if (item.kind === 'file' && !result.artifacts.some(artifact => artifact.path === item.path && artifact.sha256 === item.sha256) || item.kind === 'command' && (!item.command || item.passed !== (item.command.exitCode === 0) || createHash('sha256').update(item.command.output).digest('hex') !== item.sha256)) throw new AppError('evidence_integrity', 'Evidence is missing its captured file or command receipt', 409);
      const evidenceId = `${run.eventId}_${item.id}`;
      work.evidence.push({ ...item, id: evidenceId, taskId: task.id, revision: work.revision, createdAt: now, runId: run.eventId, treeOid: run.output?.treeOid, manifestDigest: run.output?.manifestDigest }); task.evidenceIds.push(evidenceId);
    }
    for (const question of result.questions) {
      const taskIds = [...new Set([...question.taskIds, ...(work.delivery?.taskId === task.id ? [task.id] : [])])];
      const existing = work.decisions.find(item => item.revision === work.revision && item.key === question.key);
      if (!existing) {
        work.decisions.push({ ...question, taskIds, id: randomUUID(), revision: work.revision });
        this.record(work, 'decision_requested', question.question);
      } else if (!existing.answer) {
        existing.taskIds = [...new Set([...existing.taskIds, ...taskIds])];
      }
      if (existing?.answer) continue;
      for (const dependent of work.tasks) if (taskIds.includes(dependent.id) && dependent.status !== 'verified') dependent.status = 'blocked';
    }
    const covered = task.conditionIds.every(id => this.covered(work, id, task.id, run.output?.treeOid, run.output?.manifestDigest, run.eventId));
    const unresolved = work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id));
    const usableDelivery = work.delivery?.taskId !== task.id || result.artifacts.some(item => item.bytes > 0);
    if (result.status === 'completed' && covered && usableDelivery && result.evidence.some(item => item.passed) && !unresolved) {
      task.status = 'verified'; task.resumeCondition = undefined;
      if (work.delivery?.taskId === task.id) for (const artifact of captured) artifact.published = true;
      this.record(work, 'module_verified', `${task.title}: ${result.summary}`);
    } else if (unresolved || result.status === 'blocked' && result.questions.some(question => question.taskIds.includes(task.id))) {
      task.status = 'blocked'; task.resumeCondition = 'Answer the saved decision or pending immutable tool approval';
    } else this.stall(work, task, result.failure?.reason ?? (covered ? result.summary : 'Required acceptance condition evidence is missing or failed'), result.failure?.resumeCondition ?? 'Supply new evidence or a changed repair approach', result.failure?.fingerprint);
  }
  /** Recover only with a new inspection run. Never replay an interrupted mutation or approved digest. */
  recover() {
    this.runtime.transaction(() => {
      for (const work of this.list()) {
        let changed = false;
        for (const run of this.runs(work.id).filter(item => item.status === 'running' || item.status === 'queued' || item.status === 'superseded' && !item.finishedAt)) {
          const event = this.runtime.getEvent(run.eventId);
          if (event && (event.status === 'pending' || event.status === 'running')) continue;
          work.usage.wallTimeMs += Math.max(run.reservedWallTimeMs ?? 0, run.startedAt ? Math.max(0, Date.now() - run.startedAt) : 0);
          run.status = run.revision === work.revision ? 'finished' : 'superseded'; run.outcome = 'interrupted'; run.finishedAt = Date.now(); run.reservedWallTimeMs = 0; this.saveRun(run);
          if (run.revision === work.revision) {
            const task = work.tasks.find(item => item.id === run.taskId);
            if (task) this.stall(work, task, 'Execution was interrupted; effects are uncertain and were not replayed', 'Inspect the saved worktree and supply new evidence before resuming');
          }
          changed = true;
        }
        if (changed) { this.advance(work); this.save(work); }
      }
    });
  }
  result(workId: string, eventId: string) {
    const run = this.run(eventId);
    if (!run || run.workId !== workId) throw new AppError('run_not_found', 'Run is outside this work', 404);
    const row = this.runtime.db.prepare('SELECT data FROM work_run_results WHERE event_id=?').get(eventId);
    return { run, ...(row ? JSON.parse(row.data as string) : {}) };
  }
  delegatePeer(eventId: string, targetHarness: WorkTaskInput['harness'], prompt: string) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId);
      if (!run || run.status !== 'running') throw new AppError('work_run_required', 'Peer review requires an active saved work module', 409);
      const work = this.require(run.workId);
      if (run.revision !== work.revision || !targetHarness || !work.preferences.allowedHarnesses.includes(targetHarness)) throw new AppError('peer_forbidden', 'Peer engine is outside the current work preferences', 403);
      const parent = work.tasks.find(task => task.id === run.taskId)!;
      if (parent.kind !== 'implementation' || work.tasks.length > 61 || work.tasks.filter(task => task.id.startsWith('peer_')).length >= 2) throw new AppError('peer_limit', 'Peer review requires a specific implementation module and is limited to two reviews per revision', 409);
      const key = digest([run.taskId, targetHarness, prompt]).slice(0, 16), reviewId = `peer_${key}`, integrateId = `integrate_${key}`;
      if (work.tasks.some(task => task.id === reviewId)) return;
      work.tasks.push(...tasks([
        { id: reviewId, title: `Review ${parent.title}`, instructions: `Review the implementation with this specific purpose: ${prompt}\nRead the current worktree and evidence. Record a concrete verification receipt and findings.`, kind: 'review', dependsOn: [parent.id], conditionIds: [], harness: targetHarness },
        { id: integrateId, title: `Integrate review of ${parent.title}`, instructions: 'Read the saved review findings, reconcile them with this plan and existing decisions, apply warranted corrections, and return current artifacts and verification evidence. Request a product decision only for unresolved choices that change the result.', kind: 'integration', dependsOn: [reviewId], conditionIds: [], harness: parent.harness },
      ]));
      this.record(work, 'peer_planned', `A ${targetHarness} review and a following integration module were added for: ${prompt}`); this.save(work);
    });
  }
  artifact(workId: string, artifactId: string) {
    const work = this.require(workId), artifact = work.artifacts.find(item => item.id === artifactId);
    if (!artifact) throw new AppError('artifact_not_found', 'Artifact does not belong to this work', 404);
    const row = this.runtime.db.prepare('SELECT content_base64 FROM work_artifacts WHERE id=? AND work_id=?').get(artifactId, workId);
    if (!row) throw new AppError('artifact_not_found', 'Artifact content not found', 404);
    return { artifact, contentBase64: row.content_base64 as string };
  }
  acknowledge(id: string, revision: number, actor: string) {
    return this.runtime.transaction(() => {
      const work = this.require(id); this.revision(work, revision);
      if (work.status !== 'completed' || !work.artifacts.some(item => item.revision === revision && item.published && item.bytes > 0)) throw new AppError('artifact_not_ready', 'No published delivery artifact is ready for this revision', 409);
      if (!work.deliveredAt) { work.deliveredAt = Date.now(); this.record(work, 'retrieved', 'Client explicitly acknowledged retrieval of this revision.', actor); this.save(work); }
      return work;
    });
  }
}
