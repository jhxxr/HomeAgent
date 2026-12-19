import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeStore } from './store.js';
import type { RuntimeEvent } from './types.js';
import { AppError } from '../shared/protocol.js';
import { stableJson } from './defer-hook.js';
import { authoredModules, compileModules, dependenciesReady, evidenceMatchesCheck, incrementalExecution, planningTask, readyWorkspaceTasks, reviewCorrections, revisionBase, serializeWriters, validatePlan, workspaceDependencies } from './workspace-graph.js';
import { chooseWorkspaceRoute } from './workspace-routing.js';
import { planFailover, type FailoverOffer } from './workspace-failover.js';
import { checkRequiredRuns, increaseBudgetSchema, optionalReviewAllowed, workspaceBudget } from './workspace-budget.js';
import { WorkspaceLessons } from './workspace-lessons.js';
import { WorkspaceQueue, priorityChangeSchema, type WorkPriority } from './workspace-queue.js';
import { correctionChecks, recheckError, rejectedCorrections } from './workspace-quality.js';
import { workCreateSchema, workRevisionSchema, workResultSchema, workMetricsSchema, workResumeSchema, type RevisionBase, type Work, type WorkCreate, type WorkDecision, type WorkRevision, type WorkResume, type WorkResult, type WorkRoute, type WorkRun, type WorkTask, type WorkTaskInput } from '../shared/workspace.js';
import { workDiagnosis, workFailureSchema, type WorkFailure, type WorkDiagnosis } from '../shared/workspace-failure.js';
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
function peerReview(parent: WorkTask, harness: NonNullable<WorkTaskInput['harness']>, prompt: string): WorkTask {
  return {
    id: `peer_${digest([parent.id, harness, prompt]).slice(0, 16)}`, title: `复核：${parent.title}`,
    instructions: `Review this specific aspect of the assigned implementation: ${prompt}`,
    kind: 'review', reviewFor: parent.id, dependsOn: [parent.id], conditionIds: [], harness,
    status: 'pending', attempts: 0, evidenceIds: [],
  };
}
function tasks(input: WorkTaskInput[]): WorkTask[] {
  const modules: WorkTask[] = input.map(item => ({ ...item, status: 'pending', attempts: 0, evidenceIds: [] }));
  const reviews = modules.flatMap(item => item.reviewHarness
    ? [peerReview(item, item.reviewHarness, 'Check correctness, regressions and coverage of the assigned acceptance conditions.')] : []);
  return [...modules, ...reviews];
}
function manualTasks(work: Work, modules: WorkTaskInput[]) {
  if (work.preferences.recheckFixes && !modules.some(item => item.reviewHarness)) throw new AppError('invalid_plan', '修复复验需要指定复核引擎。');
  const order = validatePlan({ ...work, tasks: modules });
  return tasks(modules.some(item => item.writePaths) ? serializeWriters(modules, order) : modules);
}
const manualConditions = (work: Work) => work.acceptanceConditions.filter(item => item.verification === 'artifact' ? !item.artifactPath : !item.command);
const acceptDelivery = '确认通过', rejectDelivery = '退回修改';

/** Work state and inbox events commit together. No process or model is kept alive while blocked. */
export class WorkspaceStore {
  readonly lessons: WorkspaceLessons;
  readonly queue: WorkspaceQueue;
  constructor(readonly runtime: RuntimeStore) {
    runtime.db.exec(workspaceSchema);
    this.lessons = new WorkspaceLessons(runtime);
    this.queue = new WorkspaceQueue(runtime);
  }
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
  private routingHistory(workId: string, kind: WorkTask['kind']): WorkRun[] {
    // Do not deserialize Git manifests or earlier comparisons just to rank
    // engines. Live calls of every kind contribute to concurrent load.
    return this.runtime.db.prepare(`SELECT json_remove(data,'$.output','$.route.selection') AS data
      FROM work_runs WHERE work_id=? AND (json_extract(data,'$.status')='running'
        OR (json_extract(data,'$.outcome')='failed' AND json_extract(data,'$.diagnosis.code') IN ('engine_unavailable','network','quota'))
        OR (json_extract(data,'$.route.kind')=? AND json_extract(data,'$.verified') IS NOT NULL))
      ORDER BY rowid DESC LIMIT 1000`).all(workId, kind).map(row => JSON.parse(row.data as string));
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
  private saveRevision(work: Work, useProjectLessons = false) {
    const { history, artifacts, evidence, usage, ...spec } = work;
    if (spec.planning?.baseline) spec.planning = { ...spec.planning, baseline: undefined };
    this.runtime.db.prepare('INSERT INTO work_revisions VALUES(?,?,?)').run(work.id, work.revision, JSON.stringify(spec));
    this.lessons.bind(work, useProjectLessons);
  }
  create(raw: WorkCreate, actor: string, useProjectLessons = false, priority: WorkPriority = 'normal') {
    if (useProjectLessons && actor !== 'operator') throw new AppError('operator_required', 'Only the operator can select project notes', 403);
    if (priority !== 'normal' && actor !== 'operator') throw new AppError('operator_required', 'Only the operator can prioritize work', 403);
    const input = workCreateSchema.parse(raw);
    return this.operation(actor, input.requestKey, { kind: 'create', input, ...(useProjectLessons ? { useProjectLessons } : {}),
      ...(priority !== 'normal' ? { priority } : {}) }, () => {
      const now = Date.now(), id = randomUUID();
      const session = this.runtime.createSession(input.scopeKey);
      const work: Work = { id, scopeKey: input.scopeKey, title: input.title ?? Array.from(input.goal.split(/\r?\n/)[0]!).slice(0, 90).join(''), goal: input.goal, plan: input.plan ?? input.goal, constraints: input.constraints, materials: input.materials,
        revision: 1, revisions: [{ number: 1, request: input.goal, source: actor, createdAt: now }],
        acceptanceConditions: input.acceptanceConditions ?? [{ id: 'goal', text: '请对照交付目标核对最终成果。', verification: 'artifact' }],
        planning: input.planning, tasks: [], decisions: input.decisions.map((decision, index) => ({ ...decision, id: randomUUID(), key: `handoff_${index}`, revision: 1, options: [], taskIds: [], source: actor, answeredAt: now })),
        artifacts: [], evidence: [], preferences: input.preferences, status: 'accepted', usage: { runs: 0, wallTimeMs: 0 }, sessionId: session.id,
        acceptedAt: now, updatedAt: now, history: [] };
      if (work.planning) work.tasks = [planningTask(work)];
      else work.tasks = manualTasks(work, input.tasks!);
      if (input.directDelivery) {
        // Assign final responsibility before dispatch. Never promote an
        // intermediate result or reuse evidence after seeing a successful run.
        work.delivery = { taskId: work.tasks[0]!.id, sourceTaskIds: [], direct: true };
        this.record(work, 'direct_delivery', '首版采用单文件直接交付，当前执行须完成全部验收并交回指定文件。');
      }
      if (work.preferences.economy || work.preferences.recheckFixes) checkRequiredRuns(work);
      this.record(work, 'accepted', 'Plan and materials saved; local execution is queued independently of this client.', actor);
      this.save(work); this.saveRevision(work, useProjectLessons); this.advance(work);
      if (priority !== 'normal') this.queue.setPriority(work, priority, 0);
      return work;
    });
  }
  reprioritize(id: string, raw: unknown) {
    const input = priorityChangeSchema.parse(raw);
    return this.operation('operator', input.requestKey, { kind: 'priority', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      if (work.status === 'completed') throw new AppError('priority_conflict', 'Completed work has no pending execution', 409);
      this.queue.setPriority(work, input.priority, input.expectedVersion);
      const label = { high: '优先', normal: '标准', background: '后台' }[input.priority];
      this.record(work, 'priority_changed', `排队优先级调整为「${label}」，仅影响后续调度。`, 'operator');
      return work;
    });
  }
  revise(id: string, raw: WorkRevision, actor: string) {
    const input = workRevisionSchema.parse(raw);
    return this.operation(actor, input.requestKey, { kind: 'revise', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      if (input.preferencesOnly) {
        const version = work.preferencesVersion ?? 0;
        if (input.preferencesOnly.expectedVersion !== version) throw new AppError('preferences_conflict', 'Execution preferences changed; refresh before saving', 409);
        const next = input.preferences!, previous = work.preferences;
        if (actor !== 'operator' && next.failover && !previous.failover) {
          throw new AppError('operator_required', 'Only the operator can enable failover without a new requirements revision', 403);
        }
        if (work.delivery?.direct && next.routing || next.economy !== previous.economy || next.recheckFixes !== previous.recheckFixes
          || stableJson(next.automation) !== stableJson(previous.automation) || next.maxConcurrentTasks !== previous.maxConcurrentTasks
          || next.maxRuns !== previous.maxRuns || next.maxWallTimeMs !== previous.maxWallTimeMs
          || previous.allowedHarnesses.some(item => !next.allowedHarnesses.includes(item))
          || next.allowedHarnesses.some(item => !previous.allowedHarnesses.includes(item) && (actor !== 'operator' || item !== next.preferredHarness))) {
          throw new AppError('invalid_preferences', 'Use a requirements revision to change permissions, limits or remove allowed engines', 409);
        }
        // A client may change future routing, but cannot carry operator-only
        // project context over to its newly selected engine.
        if (actor !== 'operator' && stableJson(previous) !== stableJson(next)) this.lessons.clearSelection(work);
        work.preferences = next; work.preferencesVersion = version + 1;
        this.record(work, 'preferences_updated', '已更新后续执行偏好。已启动的会话和交付成果保持不变。', actor);
        return work;
      }
      if (actor !== 'operator' && work.preferences.recheckFixes && input.preferences && !input.preferences.recheckFixes) {
        throw new AppError('operator_required', 'Only the operator can remove required correction rechecks', 403);
      }
      if (actor !== 'operator' && work.preferences.economy && input.preferences && (!input.preferences.economy
        || input.preferences.maxRuns > work.preferences.maxRuns || input.preferences.maxWallTimeMs > work.preferences.maxWallTimeMs
        || input.preferences.maxConcurrentTasks > work.preferences.maxConcurrentTasks)) {
        throw new AppError('operator_required', 'Only the operator can relax economy limits', 403);
      }
      if (work.revisions.length >= 100) throw new AppError('revision_limit', 'This work reached its retained revision limit', 409);
      if (input.locator?.artifactId && !work.artifacts.some(item => item.id === input.locator!.artifactId)) throw new AppError('artifact_not_found', 'Revision target is not an artifact of this work', 404);
      const prior = (input.affectedTaskIds || work.planning && !input.tasks && !input.planning && !input.plan && !input.constraints && !input.acceptanceConditions && !input.preferences)
        ? revisionBase(work) : undefined;
      const receipt = prior && this.run(work.delivery!.runId!);
      const baseline = prior && receipt?.status === 'finished' && receipt.outcome === 'completed' && receipt.workId === work.id
        && receipt.revision === prior.revision && receipt.taskId === work.delivery!.taskId && receipt.output?.commitOid === prior.commitOid
        && receipt.output.treeOid === prior.treeOid && receipt.output.manifestDigest === work.published!.manifestDigest
        && (!input.locator?.artifactId || work.artifacts.some(item => item.id === input.locator?.artifactId && item.published && item.revision === prior.revision))
        ? prior : undefined;
      if (input.affectedTaskIds && !baseline) throw new AppError('incremental_unavailable', '只能基于上一版已交付、明确写入范围的工作指定修改模块。', 409);
      // A revision is durable now; an older active executor may settle, but its result cannot advance this revision.
      this.supersede(work);
      work.revision++; work.plan = input.plan ?? work.plan; work.constraints = input.constraints ?? work.constraints;
      work.acceptanceConditions = input.acceptanceConditions ?? work.acceptanceConditions;
      work.preferences = input.preferences ?? work.preferences;
      work.incremental = undefined;
      work.planning = input.planning ?? (work.planning && !input.tasks ? { reviewHarness: work.planning.reviewHarness } : undefined);
      if (input.affectedTaskIds) this.applyIncremental(work, baseline!, input.affectedTaskIds, 'targeted');
      else if (work.planning) {
        work.planning.baseline = baseline;
        work.tasks = [planningTask(work)];
      } else work.tasks = manualTasks(work, input.tasks ?? authoredModules(work));
      work.nextBaseCommit = work.published?.commitOid ?? work.initialBase?.commitOid;
      work.base = undefined; work.outputs = {}; work.delivery = undefined;
      work.revisions.push({ number: work.revision, request: input.request, source: actor, createdAt: Date.now(), ...(input.locator ? { locator: input.locator } : {}) });
      work.deliveredAt = undefined; work.status = 'accepted';
      if (work.preferences.economy || work.preferences.recheckFixes) checkRequiredRuns(work);
      this.record(work, 'revised', input.request, actor); this.saveRevision(work); this.advance(work); return work;
    });
  }
  /** Operator-only allowance change. No new requirements, approvals, session
   * resets or replay of stalled work. Only pending steps can be queued. */
  increaseBudget(id: string, raw: unknown) {
    const input = increaseBudgetSchema.parse(raw);
    return this.operation('operator', input.requestKey, { kind: 'increase_budget', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      if (!['budget_exhausted', 'completed'].includes(work.status) || work.preferences.maxRuns !== input.expectedMaxRuns
        || work.usage.runs !== input.expectedRuns || work.preferences.maxWallTimeMs - work.usage.wallTimeMs < 1000
        || this.runs(id).some(run => run.status === 'queued' || run.status === 'running')) {
        throw new AppError('budget_conflict', 'Check the current work, remaining time and execution allowance before increasing it', 409);
      }
      work.preferences.maxRuns = input.maxRuns;
      work.preferencesVersion = (work.preferencesVersion ?? 0) + 1;
      checkRequiredRuns(work);
      this.record(work, 'budget_increased', `执行总上限由 ${input.expectedMaxRuns} 次增加至 ${input.maxRuns} 次，累计已用 ${input.expectedRuns} 次。`, 'operator');
      if (work.status === 'budget_exhausted') this.advance(work);
      return work;
    });
  }
  answer(id: string, decisionId: string, input: { expectedRevision: number; requestKey: string; answer: string }, actor: string) {
    return this.operation(actor, input.requestKey, { kind: 'answer', id, decisionId, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      const decision = work.decisions.find(item => item.id === decisionId && item.revision === work.revision);
      if (!decision) throw new AppError('decision_not_found', 'Current work decision not found', 404);
      if (decision.answer) throw new AppError('decision_resolved', 'Decision already answered; append a requirements revision to change it', 409);
      if (decision.acceptance) {
        if (actor !== 'operator') throw new AppError('operator_required', 'Only the operator can accept a final delivery in the workspace', 403);
        if (input.answer !== acceptDelivery && input.answer !== rejectDelivery) throw new AppError('acceptance_choice', 'Choose an explicit acceptance decision', 400);
        this.resolveAcceptance(work, decision.acceptance, input.answer === acceptDelivery);
      }
      decision.answer = input.answer; decision.source = actor; decision.answeredAt = Date.now();
      for (const task of work.tasks) {
        if (task.status !== 'blocked' || !decision.taskIds.includes(task.id) || work.decisions.some(other => other.revision === work.revision && !other.answer && other.taskIds.includes(task.id))) continue;
        const owner = task.runId && this.run(task.runId);
        if (owner && (owner.status === 'running' || owner.outcome === 'deferred')) continue;
        if (work.tasks.some(item => item.repairFor === task.id)) continue;
        task.status = 'pending';
      }
      this.record(work, 'decision_answered', `${decision.question}\n${input.answer}`, actor); this.advance(work); return work;
    });
  }
  private resolveAcceptance(work: Work, candidate: NonNullable<WorkDecision['acceptance']>, accept: boolean) {
    const run = this.run(candidate.runId), task = work.tasks.find(item => item.id === work.delivery?.taskId);
    const output = run?.output;
    if (!run || !output || !task || run.workId !== work.id || run.revision !== work.revision || run.taskId !== task.id
      || task.runId !== run.eventId || task.status !== 'blocked' || run.status !== 'finished' || run.outcome !== 'completed'
      || output.treeOid !== candidate.treeOid || output.manifestDigest !== candidate.manifestDigest
      || !work.acceptanceConditions.every(item => this.covered(work, item.id, task.id, output.treeOid, output.manifestDigest, run.eventId))) {
      throw new AppError('acceptance_stale', 'The candidate no longer matches the final execution and evidence', 409);
    }
    if (!accept) {
      this.stall(work, task, '操作者退回了本次成果。', '请补充修改要求，或提供新的证据和修复思路。', workDiagnosis('operator_rejected'));
      run.diagnosis = task.diagnosis; this.saveRun(run);
      return;
    }
    const ids = new Set(candidate.artifacts.map(item => item.id));
    const artifacts = work.artifacts.filter(item => item.taskId === task.id && item.revision === work.revision && ids.has(item.id));
    if (artifacts.length !== ids.size || !artifacts.some(item => item.bytes > 0)) throw new AppError('acceptance_stale', 'The candidate artifacts are no longer available', 409);
    task.status = 'verified'; task.resumeCondition = undefined;
    run.verified = true; this.saveRun(run);
    for (const artifact of artifacts) artifact.published = true;
    this.saveVerifiedOutput(work, task, output);
  }
  resume(id: string, raw: WorkResume, actor: string) {
    const input = workResumeSchema.parse(raw);
    return this.operation(actor, input.requestKey, { kind: 'resume', id, input }, () => {
      const work = this.require(id); this.revision(work, input.expectedRevision);
      if (work.status === 'budget_exhausted') throw new AppError('resume_conflict', 'Revise the exhausted budget before continuing', 409);
      const fingerprint = digest(input.evidence.normalize('NFC').replace(/\s+/gu, ' ')), originalFingerprint = digest(input.evidence);
      const attempts = input.expectedAttempts;
      if (attempts && Object.keys(attempts).length !== input.taskIds.length) throw new AppError('resume_conflict', 'Attempt selection changed', 409);
      for (const taskId of input.taskIds) {
        const task = work.tasks.find(item => item.id === taskId);
        if (!task || task.status !== 'stalled') throw new AppError('resume_conflict', 'Only stalled modules may resume with new evidence', 409);
        if (attempts && (!Object.hasOwn(attempts, taskId) || attempts[taskId] !== task.attempts)) throw new AppError('resume_conflict', 'Inspect the latest attempt before continuing', 409);
        if (task.diagnosis?.requiresInspection && (!input.inspected || !attempts)) {
          throw new AppError('inspection_required', 'Inspect saved effects first; confirm the exact attempts before resuming', 409);
        }
        if (work.history.some(item => item.kind === `resume:${taskId}:${fingerprint}` || item.kind === `resume:${taskId}:${originalFingerprint}`)) {
          throw new AppError('no_new_evidence', 'This evidence already failed to make progress; save a changed repair approach', 409);
        }
        if (task.diagnosis?.requiresInspection) this.record(work, 'effects_inspected', `${task.title}：已确认核对第 ${task.attempts} 次执行的现场。`, actor);
        task.status = 'pending'; delete task.diagnosis;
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
      && work.acceptanceConditions.every(condition => this.covered(work, condition.id, delivery.id, work.published!.treeOid, work.published!.manifestDigest, work.delivery?.runId)) && work.artifacts.some(item => item.revision === work.revision && item.published)) {
      if (work.status !== 'completed') this.record(work, 'completed', 'Combined delivery tree, final artifact and every acceptance condition have recorded verification evidence.');
      work.status = 'completed'; return;
    }
    // Accepting an already verified candidate requires no more runs, even at the exact budget boundary.
    if (work.decisions.some(item => item.revision === work.revision && item.acceptance && !item.answer)) {
      work.status = 'blocked'; return;
    }
    for (const correction of reviewCorrections(work)) {
      const checks = correctionChecks(work, correction);
      work.tasks.push(correction, ...checks);
      this.record(work, 'review_changes_requested', `${correction.title}，修复后将重新核对原完成条件。`);
      if (checks.length) this.record(work, 'rechecks_planned', `已安排 ${checks.length} 项只读复验。逐条核对阻断问题后，依赖模块才能继续。`);
    }
    for (const fix of rejectedCorrections(work)) {
      const diagnosis = workDiagnosis('review_unresolved');
      const findings = fix.rework!.feedback.flatMap(item => item.findings);
      this.stall(work, fix, findings.join('\n'), diagnosis.guidance, diagnosis);
      this.record(work, 'recheck_rejected', `${fix.title} 仍有 ${findings.length} 条复验意见，已暂停，等待新的修复线索。`);
    }
    const budget = workspaceBudget(work);
    const shortfall = (work.preferences.economy || work.preferences.recheckFixes) && budget.spare < 0;
    if (shortfall || !budget.remaining || work.preferences.maxWallTimeMs - work.usage.wallTimeMs < 1000) {
      if (live.some(run => run.status === 'running')) return;
      for (const run of live) {
        const event = this.runtime.getEvent(run.eventId);
        if (event?.status === 'pending') this.runtime.markEvent(run.eventId, 'done', 'Saved execution budget exhausted');
        run.status = 'finished'; run.outcome = 'budget_exhausted'; run.finishedAt = Date.now(); this.saveRun(run);
        const task = work.tasks.find(item => item.id === run.taskId);
        if (task && !task.attempts && event?.source === 'workspace' && event.status === 'pending') task.status = 'pending';
        else if (task) { task.status = 'stalled'; task.lastFailure = 'Saved execution budget exhausted'; task.resumeCondition = 'Increase the explicit work budget'; }
      }
      if (work.status !== 'budget_exhausted') this.record(work, 'budget_exhausted', shortfall
        ? `完成本版至少还需 ${budget.required} 次执行，剩余 ${budget.remaining} 次。已停止新执行，未跳过复核或交付。`
        : 'Execution budget exhausted. Increase the saved budget in a revision before starting further runs.');
      work.status = 'budget_exhausted'; return;
    }
    if (!work.delivery && work.tasks.every(task => task.status === 'verified' || task.status === 'reused') && work.base) {
      const consumed = new Set(work.tasks.flatMap(task => workspaceDependencies(work, task)));
      const sources = work.tasks.filter(task => task.status === 'verified' && !consumed.has(task.id)).map(task => task.id);
      const final: WorkTask = { id: '__delivery', title: 'Deliver and verify the combined result', kind: 'delivery', instructions: 'Compose every selected module output. Review and verify the actual combined files against all acceptance conditions. Capture the usable final artifact from this tree. Branch-local evidence is insufficient for final delivery.', dependsOn: sources, conditionIds: work.acceptanceConditions.map(item => item.id), status: 'pending', attempts: 0, evidenceIds: [] };
      work.tasks.push(final); work.delivery = { taskId: final.id, sourceTaskIds: sources };
      this.record(work, 'delivery_planned', 'All modules returned; combined delivery and final verification queued.');
    }
    const cap = work.base ? budget.concurrency : 1;
    const slots = Math.min(cap - live.length, budget.remaining - live.filter(run => run.status === 'queued').length);
    const ready = readyWorkspaceTasks(work, slots);
    if (ready.length && !live.length) this.queue.ready(work);
    for (const task of ready) {
      const session = task.ownerSessionId ? this.runtime.getSession(task.ownerSessionId)! : this.runtime.createSession(work.scopeKey);
      task.ownerSessionId = session.id;
      // A queued task can be parked by another module's question before it
      // spends an attempt. Never deduplicate the wakeup onto that closed event.
      const receipt = this.runtime.enqueueEvent({ scopeKey: work.scopeKey, sessionId: session.id, source: 'workspace', dedupeKey: `${work.id}:${work.revision}:${task.id}:${task.attempts + 1}:${task.runId ?? ''}`,
        payload: { text: `Execute saved work ${work.id} revision ${work.revision}, module ${task.id}.`, workId: work.id, revision: work.revision, taskId: task.id, ...(task.harness || work.preferences.preferredHarness ? { harness: task.harness ?? work.preferences.preferredHarness } : {}) } });
      task.status = 'queued'; task.runId = receipt.event.id;
      this.saveRun({ eventId: receipt.event.id, workId: work.id, revision: work.revision, taskId: task.id, sessionId: session.id, executionId: receipt.event.id, status: 'queued' });
      this.record(work, 'module_queued', `${task.title} queued in its registered isolated worktree.`);
    }
    if (live.length || ready.length) work.status = work.executedAt ? 'running' : 'accepted';
    else work.status = work.tasks.some(task => task.status === 'blocked') ? 'blocked' : 'stalled';
  }
  pinBase(eventId: string, raw: WorkspaceGitReceipt) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId); if (!run || run.status !== 'running') return;
      const work = this.require(run.workId); if (work.revision !== run.revision) return;
      const base = workspaceGitSnapshotSchema.parse(raw), manifest = base.manifest;
      if (manifest.workId !== work.id || manifest.revision !== work.revision || manifest.kind !== 'base' || work.nextBaseCommit && (manifest.base as { commitOid?: string } | undefined)?.commitOid !== work.nextBaseCommit) throw new AppError('work_base_binding', 'Pinned base does not match the assigned work revision', 409);
      const prior = work.incremental ?? work.planning?.baseline;
      if (prior && (prior.commitOid !== work.nextBaseCommit || base.treeOid !== prior.treeOid || manifest.treeOid !== prior.treeOid
        || (manifest.base as { treeOid?: string })?.treeOid !== prior.treeOid)) {
        throw new AppError('work_base_binding', 'Incremental revision must start from the exact published tree', 409);
      }
      if (work.base && (work.base.commitOid !== base.commitOid || work.base.manifestDigest !== base.manifestDigest)) throw new AppError('work_base_changed', 'Work revision already has a different immutable base', 409);
      if (!work.base) {
        work.base = base; work.initialBase ??= base;
        this.record(work, 'base_pinned', `Pinned immutable base ${base.commitOid}.`); this.advance(work); this.save(work);
      }
    });
  }
  /** Atomic classification, hourly reservation and work budget admission inside the inbox claim transaction. */
  admit(event: RuntimeEvent, active: RuntimeEvent[], options: { parallel: boolean; maxRunsPerHour: number; timeoutMs: number; freeSlots?: number }): string | null | false {
    if (options.freeSlots !== undefined && options.freeSlots < 1) return false;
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
    const budget = workspaceBudget(work);
    const group = options.parallel ? `${work.id}:${work.revision}` : null, cap = options.parallel ? budget.concurrency : 1;
    if (active.some(item => !group || item.runGroup !== group) || active.length >= cap || active.some(item => item.sessionId === event.sessionId)) return false;
    if (!dependenciesReady(work, task) || work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id))) return false;
    const reserved = this.runs(work.id).filter(item => this.runtime.getEvent(item.eventId)?.status === 'running').reduce((sum, item) => sum + (item.reservedWallTimeMs ?? 0), 0);
    const remaining = work.preferences.maxWallTimeMs - work.usage.wallTimeMs - reserved;
    if (remaining < 1000 || !budget.remaining || (work.preferences.economy || work.preferences.recheckFixes) && budget.spare < 0) {
      if (!active.length) { this.advance(work); this.save(work); }
      return false;
    }
    if (!this.runtime.reserveRun(event.scopeKey, options.maxRunsPerHour)) return false;
    // Before the first base ACK the other roots are still pending. Reserve
    // their shares, but do not divide by slots unavailable on this device
    // or server, or by unused capacity on a serial tail.
    const runnable = work.tasks.filter(item => (item.status === 'queued' || item.status === 'pending') && dependenciesReady(work, item)
      && !work.decisions.some(decision => decision.revision === work.revision && !decision.answer && decision.taskIds.includes(item.id)));
    const shares = Math.max(1, Math.min(runnable.length, cap - active.length, options.freeSlots ?? cap, budget.remaining));
    const reservation = Math.max(1000, Math.min(options.timeoutMs, Math.floor(remaining / shares)));
    if (!this.start(event, reservation)) throw new AppError('obsolete_work_run', 'Workspace admission changed', 409);
    this.queue.admitted(work, active);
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
      const current = work.revision === origin.revision && origin.outcome === 'deferred' && !!task && task.status === 'blocked' && task.runId === origin.eventId && call?.sessionId === event.sessionId;
      const run: WorkRun = { eventId: event.id, workId: work.id, revision: origin.revision, taskId: origin.taskId, sessionId: event.sessionId ?? undefined, executionId: origin.executionId ?? origin.eventId, status: current ? 'queued' : 'superseded' };
      if (current) { task!.status = 'queued'; task!.runId = event.id; }
      this.saveRun(run); this.save(work); return run;
    });
  }
  private covered(work: Work, id: string, taskId?: string, treeOid?: string, manifestDigest?: string, runId?: string) {
    const condition = work.acceptanceConditions.find(item => item.id === id);
    return !!condition && work.evidence.some(item => item.revision === work.revision && (!taskId || item.taskId === taskId) && (!treeOid || item.treeOid === treeOid)
      && (!manifestDigest || item.manifestDigest === manifestDigest) && (!runId || item.runId === runId)
      && evidenceMatchesCheck(condition, item));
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
  route(eventId: string, available: WorkRoute['harness'][], projectDefault: WorkRoute['harness'], resume?: WorkRoute['harness']) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId);
      if (!run || run.status !== 'running') throw new AppError('obsolete_work_run', 'Cannot route an inactive work event', 409);
      const work = this.require(run.workId);
      const task = work.tasks.find(item => item.id === run.taskId && item.runId === eventId && item.status === 'running');
      if (!task || run.revision !== work.revision) throw new AppError('obsolete_work_run', 'Cannot route an obsolete work event', 409);
      if (run.route) return run.route;
      if (task.failover && !task.route && task.failover.scopeVersion !== this.runtime.getScope(work.scopeKey)?.updatedAt) {
        throw new AppError('permissions_changed', 'The project binding changed before failover', 409);
      }
      const adaptive = work.preferences.routing && !resume && !task.route && !task.harness && !work.preferences.preferredHarness;
      const route = chooseWorkspaceRoute(work, task, available, projectDefault, adaptive ? this.routingHistory(work.id, task.kind) : [], resume, run.reservedWallTimeMs);
      task.route ??= route;
      run.route = route;
      this.saveRun(run); this.save(work);
      return route;
    });
  }
  finish(eventId: string, raw: WorkResult | undefined, outcome: string, problem?: string | { message?: string; code?: WorkFailure }, rawOutput?: WorkspaceGitReceipt, conflict?: Record<string, unknown>, metrics?: WorkRun['metrics'], offer?: FailoverOffer) {
    return this.runtime.transaction(() => {
      const run = this.run(eventId); if (!run) return;
      if (run.status === 'finished' && !run.resultDigest) return this.require(run.workId);
      const error = typeof problem === 'string' ? problem : problem?.message;
      const failure = typeof problem === 'object' ? workFailureSchema.safeParse(problem?.code).data : undefined;
      const result = raw ? workResultSchema.parse(raw) : undefined;
      const output = rawOutput ? workspaceGitSnapshotSchema.parse(rawOutput) : undefined;
      const resultDigest = digest({ result, outcome, error, output, conflict });
      if (run.resultDigest) {
        if (run.resultDigest !== resultDigest) throw new AppError('result_conflict', 'Run already settled with a different result', 409);
        return this.require(run.workId);
      }
      // Only the first settlement records diagnostics. They are not part of
      // the result digest, execution quota, or model-supplied acceptance proof.
      if (metrics && run.route && run.startedAt) run.metrics = workMetricsSchema.safeParse(metrics).data;
      const work = this.require(run.workId), now = Date.now();
      if (result && (result.workId !== work.id || result.revision !== run.revision || result.taskId !== run.taskId)) throw new AppError('result_binding', 'Result does not belong to its assigned work revision', 409);
      this.runtime.db.prepare('INSERT INTO work_run_results VALUES(?,?)').run(eventId, JSON.stringify({ result, outcome, error, output, conflict }));
      const charged = run.startedAt ? Math.max(0, now - run.startedAt) : 0;
      const owner = offer && work.tasks.find(item => item.id === run.taskId);
      const scope = offer && this.runtime.getScope(work.scopeKey);
      const retry = offer && owner && scope?.enabled && scope.updatedAt === offer.scopeVersion && run.startedAt
        && outcome === 'failed' && !result && !output && !conflict && this.runtime.getEvent(eventId)?.source === 'workspace'
        && !this.runtime.db.prepare('SELECT 1 FROM runtime_deferred_calls WHERE session_id=? LIMIT 1').get(run.sessionId ?? '')
        ? planFailover(work, owner, run, failure, offer, this.runs(work.id), now) : undefined;
      // A lost/cancelled executor may have spent its whole reservation before the receipt vanished.
      const uncertain = !retry && (outcome === 'cancelled' || outcome === 'failed' && !result && !conflict);
      work.usage.wallTimeMs += uncertain ? Math.max(charged, run.reservedWallTimeMs ?? 0) : charged;
      run.resultDigest = resultDigest; run.finishedAt = now; run.outcome = outcome; run.reservedWallTimeMs = 0;
      if (run.revision !== work.revision || run.status === 'superseded') {
        run.status = 'superseded'; this.saveRun(run); this.record(work, 'obsolete_result', `Revision ${run.revision} result retained on its run; it cannot satisfy current acceptance conditions.`); this.advance(work); this.save(work); return work;
      }
      if (run.status !== 'running') throw new AppError('result_state', 'Only an admitted active module may report results', 409);
      const task = work.tasks.find(item => item.id === run.taskId)!;
      if (retry && offer) {
        // Retain the failed event/session and create a separate checkout owner.
        // advance() queues the replacement under the ordinary admission limits.
        run.status = 'finished'; run.failover = retry; run.diagnosis = workDiagnosis(retry.cause);
        task.failover = { ...retry, scopeVersion: offer.scopeVersion };
        task.status = 'pending'; delete task.ownerSessionId; delete task.route;
        this.record(work, 'engine_failover', `${task.title}：${retry.from} ${run.diagnosis.title}。${retry.safety === 'not_started'
          ? '引擎未启动' : '只读规划的文件树未变'}，改用 ${retry.to} 的新会话，仅切换一次。`);
      } else if (outcome === 'deferred' && (task.kind === 'planning' || task.reviewFor)) {
        run.status = 'finished'; this.stall(work, task, '只读阶段不能请求操作审批。', '核对执行端与任务权限后提供新线索。');
      } else if (outcome === 'deferred') {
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
            if (work.delivery?.direct) {
              const input = manifest.input as Partial<WorkspaceGitReceipt> | undefined;
              if (task.id !== work.delivery.taskId || work.tasks.length !== 1 || work.revision !== 1 || manifest.resolution
                || manifest.treeOid !== output.treeOid || input?.ref !== work.base.ref || input.commitOid !== work.base.commitOid
                || input.treeOid !== work.base.treeOid || input.manifestDigest !== work.base.manifestDigest) {
                throw new AppError('work_output_binding', 'Direct delivery must use the exact pinned base as its only input', 409);
              }
            }
            run.output = output;
          }
          if (task.status === 'blocked' && !work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id))) {
            // A decision arrived and was answered after dispatch. Preserve the
            // stale result for inspection without releasing consumers or retrying.
            this.stall(work, task, '执行期间出现了新的决定，原结果未用于交付。', '检查已保存的工作目录，确认如何应用新决定后再继续。', workDiagnosis('stale', true));
          } else if (task.kind === 'planning' && result.status === 'completed') this.installPlan(work, task, run, result);
          else {
            this.applyResult(work, task, run, result);
            if (task.status === 'verified' && output) this.saveVerifiedOutput(work, task, output);
          }
        } else if (conflict && !work.delivery?.direct && task.kind !== 'planning' && !task.reviewFor && task.kind !== 'repair' && work.tasks.filter(item => item.kind === 'repair').length < 2) {
          const id = `__repair_${digest([task.id, conflict]).slice(0, 16)}`;
          const repair: WorkTask = { id, title: `Resolve integration of ${task.title}`, kind: 'repair', repair: conflict, repairFor: task.id,
            instructions: `Resolve the recorded composition conflict and complete the original assigned stage: ${task.instructions}\nUse immutable input snapshots and existing gated tools. Preserve every disjoint input edit; do not choose a side without checking plan and decisions. Verify the repaired combined files and return the required artifacts.`,
            dependsOn: workspaceDependencies(work, task), conditionIds: [...task.conditionIds], status: 'pending', attempts: 0, evidenceIds: [] };
          task.status = 'blocked'; task.resumeCondition = 'Await the bounded integration repair'; work.tasks.push(repair);
          if (work.delivery?.taskId === task.id) work.delivery.taskId = id;
          this.record(work, 'integration_conflict', `Inputs preserved; bounded repair ${id} queued.`);
        } else {
          const event = outcome === 'completed' && !result ? this.runtime.getEvent(eventId) : undefined;
          const approval = event?.source === 'approval' && typeof event.payload.deferredId === 'string' ? this.runtime.getDeferred(event.payload.deferredId) : undefined;
          const code = failure ?? (approval && approval.decision !== 'approved' ? 'permission'
            : outcome === 'cancelled' ? 'interrupted' : outcome === 'failed' ? 'uncertain' : 'invalid_report');
          const diagnosis = workDiagnosis(code, uncertain || ['timeout', 'interrupted', 'uncertain', 'stale'].includes(code));
          this.stall(work, task, error ?? diagnosis.title, diagnosis.guidance, diagnosis);
        }
      }
      if (task.status === 'stalled') run.diagnosis = task.diagnosis;
      else if (task.status === 'verified' || task.status === 'blocked') {
        delete task.lastFailure; delete task.failureFingerprint; delete task.diagnosis;
      }
      if (task.status === 'verified' && task.reviewFor && result?.review) run.reviewVerdict = result.review.verdict;
      if (run.route && outcome === 'completed' && result) {
        if (task.status === 'verified' || task.kind === 'planning' && work.planning?.runId === run.eventId) run.verified = true;
        else if (task.status === 'stalled') run.verified = false;
      }
      this.saveRun(run); this.advance(work); this.save(work); return work;
    });
  }
  private applyIncremental(work: Work, baseline: RevisionBase, ids: string[], via: 'planner' | 'targeted') {
    const change = incrementalExecution(work, baseline, ids, via);
    work.incremental = change;
    work.tasks = tasks(baseline.modules);
    for (const item of work.tasks) if (change.reusedTaskIds.includes(item.id)) item.status = 'reused';
    this.record(work, 'incremental_plan', `沿用第 ${baseline.revision} 版文件，重做 ${change.affectedTaskIds.length} 个模块，复用 ${change.reusedTaskIds.length} 个模块；全部完成条件将重新验证。`);
  }
  /** Validate before replacing the sole planning task. This transaction also
   * settles the planner and queues the roots, so replay cannot split twice. */
  private installPlan(work: Work, task: WorkTask, run: WorkRun, result: WorkResult) {
    const source = run.output?.manifest.input as Partial<WorkspaceGitReceipt> | undefined;
    if (!work.planning || !work.base || !run.output || work.tasks.length !== 1 || task.id !== '__plan'
      || source?.commitOid !== work.base.commitOid || source.manifestDigest !== work.base.manifestDigest || source.ref !== work.base.ref
      || source.treeOid !== work.base.treeOid || run.output.treeOid !== work.base.treeOid || run.output.manifest.treeOid !== work.base.treeOid
      || run.output.manifest.resolution || !!result.modules === !!result.affectedTaskIds || result.questions.length || result.review || result.failure || result.evidence.length || result.artifacts.length
      || work.decisions.some(item => item.revision === work.revision && !item.answer)) {
      return this.stall(work, task, '规划回执缺少分工、快照不一致或含有越权结果。', '核对原始项目快照，仅提交只读分工建议。');
    }
    let modules;
    try {
      if (result.affectedTaskIds) {
        const prior = work.planning.baseline;
        if (!prior || prior.treeOid !== work.base.treeOid || prior.commitOid !== work.nextBaseCommit) throw new AppError('invalid_plan', '没有可复用的已交付快照。');
        this.applyIncremental(work, prior, result.affectedTaskIds, 'planner');
        modules = prior.modules;
      } else {
        modules = compileModules(work, result.modules!);
        if (modules.length < result.modules!.length) {
          work.planning.mergedSteps = result.modules!.length - modules.length;
          this.record(work, 'plan_compacted', `相同写入范围的连续步骤合并后，实施模块从 ${result.modules!.length} 个减少到 ${modules.length} 个。`);
        }
        work.tasks = tasks(modules);
      }
    }
    catch (error) {
      if (!(error instanceof AppError) || error.code !== 'invalid_plan') throw error;
      return this.stall(work, task, error.message, '请补充分工线索，或调整方案和可用额度后重新规划。');
    }
    work.planning.summary = result.summary;
    work.planning.runId = run.eventId;
    delete work.planning.baseline;
    // Keep the original request intact, alongside the graph chosen for this exact revision.
    this.runtime.db.prepare("UPDATE work_revisions SET data=json_set(data,'$.generatedPlan',json(?)) WHERE work_id=? AND revision=?")
      .run(JSON.stringify({ summary: result.summary, runId: run.eventId, modules, incremental: work.incremental }), work.id, work.revision);
    if (!work.incremental) this.record(work, 'plan_accepted', `已安排 ${modules.length} 个模块，${modules.filter(item => item.serializedAfter).length} 个因写入范围重叠改为顺序执行。`);
  }
  private saveVerifiedOutput(work: Work, task: WorkTask, output: WorkspaceGitReceipt) {
    (work.outputs ??= {})[task.id] = output;
    if (task.kind === 'repair' && task.repairFor) {
      const target = work.tasks.find(item => item.id === task.repairFor);
      if (target) { target.status = 'verified'; target.handoff = task.handoff; work.outputs[target.id] = output; }
    }
    if (work.delivery?.taskId === task.id) {
      work.published = output; work.delivery.treeOid = output.treeOid; work.delivery.manifestDigest = output.manifestDigest;
      work.delivery.runId = task.runId; work.artifactReadyAt = Date.now();
    }
  }
  private stall(work: Work, task: WorkTask, reason: string, resumeCondition: string, diagnosis: WorkDiagnosis = workDiagnosis('task_failed'), fingerprint = digest(reason)) {
    task.status = 'stalled'; task.lastFailure = reason; task.failureFingerprint = fingerprint; task.resumeCondition = resumeCondition;
    task.diagnosis = diagnosis;
    this.record(work, 'module_stalled', `${task.title}: ${reason}\nResume when: ${resumeCondition}`);
  }
  private applyResult(work: Work, task: WorkTask, run: WorkRun, result: WorkResult) {
    const now = Date.now(), allowed = new Set(task.conditionIds), captured: Work['artifacts'] = [];
    if (result.modules || result.affectedTaskIds || task.kind === 'planning' && (result.evidence.length || result.artifacts.length)) throw new AppError('planning_binding', 'Only the current read-only planner can propose modules; it cannot certify artifacts or checks', 409);
    if (result.review && !task.reviewFor) throw new AppError('review_binding', 'Only a requested peer review may issue a verdict', 409);
    const reviewed = task.reviewFor ?? task.integrationFor;
    if (reviewed && result.status === 'completed') {
      const original = work.outputs?.[reviewed], input = run.output?.manifest.input as { treeOid?: string } | undefined;
      if (!original || input?.treeOid !== original.treeOid || !run.output || run.output.manifest.treeOid !== run.output.treeOid) {
        return this.stall(work, task, '复核或修复使用的快照与原实现不符。', '请核对输入快照和输出回执。');
      }
      if (task.reviewFor && !result.review) return this.stall(work, task, '复核缺少明确结论。', '请返回通过或需要修复的具体问题。');
      if (task.reviewFor && (run.output.treeOid !== original.treeOid || result.evidence.some(item => item.kind !== 'file' || item.command))) {
        return this.stall(work, task, '只读复核的文件树或证据与输入不符。', '请核对原始快照，使用未修改的文件作为复核证据。');
      }
      if (task.reviewFor && work.preferences.recheckFixes && (result.failure || result.questions.length || result.evidence.some(item => !item.passed))) {
        return this.stall(work, task, '复核报告含失败记录或未决问题，不能视为通过。', '请先核对结果并补齐有效的文件证据。', workDiagnosis('evidence_missing'));
      }
      if (task.recheckOf) {
        const reason = recheckError(work, task, result);
        if (reason) return this.stall(work, task, reason, '请核对原阻断问题和当前修复快照，按问题编号补齐文件证据。', workDiagnosis('evidence_missing'));
      }
      if (task.integrationFor && (run.output.treeOid === original.treeOid || run.output.treeOid === task.rework?.rejectedTree)) {
        return this.stall(work, task, '复核要求修复，但交回的文件树没有变化。', '请检查复核问题并提供修复方案。');
      }
    }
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
      if (item.kind === 'file' && !result.artifacts.some(artifact => artifact.path === item.path && artifact.sha256 === item.sha256 && item.passed === (artifact.bytes > 0)) || item.kind === 'command' && (!item.command || item.passed !== (item.command.exitCode === 0) || createHash('sha256').update(item.command.output).digest('hex') !== item.sha256)) throw new AppError('evidence_integrity', 'Evidence is missing its captured file or command receipt', 409);
      const evidenceId = `${run.eventId}_${item.id}`;
      work.evidence.push({ ...item, id: evidenceId, taskId: task.id, revision: work.revision, createdAt: now, runId: run.eventId, treeOid: run.output?.treeOid, manifestDigest: run.output?.manifestDigest }); task.evidenceIds.push(evidenceId);
    }
    for (const question of result.questions) {
      // A question cannot turn a reused file into a new writer with its own run.
      const referencesReuse = work.tasks.some(item => item.status === 'reused' && question.taskIds.includes(item.id));
      const taskIds = [...new Set([...question.taskIds, ...(work.delivery?.taskId === task.id || referencesReuse ? [task.id] : [])])];
      const existing = work.decisions.find(item => item.revision === work.revision && item.key === question.key);
      if (!existing) {
        work.decisions.push({ ...question, taskIds, id: randomUUID(), revision: work.revision });
        this.record(work, 'decision_requested', question.question);
      } else if (!existing.answer) {
        existing.taskIds = [...new Set([...existing.taskIds, ...taskIds])];
      }
      if (existing?.answer) continue;
      for (const dependent of work.tasks) {
        if (!taskIds.includes(dependent.id) || ['verified', 'reused', 'stalled'].includes(dependent.status)) continue;
        if (dependent.status === 'queued' && dependent.runId) {
          const queued = this.run(dependent.runId), event = this.runtime.getEvent(dependent.runId);
          // Park only an unclaimed workspace event. Approval resumes keep
          // their exact origin and are gated separately at admission.
          if (queued?.status !== 'queued' || event?.status !== 'pending' || event.source !== 'workspace') continue;
          this.runtime.markEvent(event.id, 'done', 'Waiting for a workspace decision before admission');
          this.saveRun({ ...queued, status: 'finished', outcome: 'blocked_before_start', finishedAt: now });
        }
        dependent.status = 'blocked';
      }
    }
    const covered = task.conditionIds.every(id => this.covered(work, id, task.id, run.output?.treeOid, run.output?.manifestDigest, run.eventId));
    const unresolved = work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id));
    if (result.evidence.some(item => item.kind === 'command' && item.command?.exitCode === null)) {
      const diagnosis = workDiagnosis('uncertain', true);
      return this.stall(work, task, '验证命令未返回明确退出码，不能确认执行结果。', diagnosis.guidance, diagnosis);
    }
    if (work.delivery?.direct && result.status === 'completed' && !unresolved && (result.artifacts.length !== 1
      || result.artifacts[0]?.path !== task.writePaths?.[0] || result.evidence.some(item => !item.passed) || result.failure || result.questions.length)) {
      return this.stall(work, task, '直接交付须仅包含指定文件，且所有检查通过、没有待解决问题。', '核对文件和实际检查记录，再补充修复线索。',
        workDiagnosis(result.evidence.some(item => !item.passed) ? 'check_failed' : 'evidence_missing'));
    }
    const usableDelivery = work.delivery?.taskId !== task.id || result.artifacts.some(item => item.bytes > 0);
    if (result.status === 'completed' && covered && usableDelivery && result.evidence.some(item => item.passed) && !unresolved) {
      const manual = work.delivery?.taskId === task.id ? manualConditions(work) : [];
      if (manual.length) {
        // A real receipt proves what ran, not that an arbitrary proposal proves a free-text requirement.
        const question = '以下条件未指定准确的检查方式。请核对本次成果与执行证据，确认是否满足要求。';
        work.decisions.push({
          id: randomUUID(), key: `acceptance_${run.eventId}`, revision: work.revision, question, taskIds: [task.id],
          options: [acceptDelivery, rejectDelivery],
          acceptance: { runId: run.eventId, treeOid: run.output!.treeOid, manifestDigest: run.output!.manifestDigest,
            conditionIds: manual.map(item => item.id), artifacts: captured.map(({ id, title, path }) => ({ id, title, path })) },
        });
        task.status = 'blocked'; task.resumeCondition = '等待操作者核对本次成果和未绑定的完成条件。';
        this.record(work, 'acceptance_requested', question); return;
      }
      task.status = 'verified'; task.resumeCondition = undefined;
      task.handoff = { summary: result.summary, artifactIds: captured.map(item => item.id), ...(result.review ? { review: result.review } : {}) };
      if (work.delivery?.taskId === task.id) for (const artifact of captured) artifact.published = true;
      if (task.recheckOf && result.review?.verdict === 'pass') this.record(work, 'recheck_passed', `${task.title}：已逐项核对修复快照。`);
      else this.record(work, 'module_verified', `${task.title}: ${result.summary}`);
    } else if (unresolved || result.status === 'blocked' && result.questions.some(question => question.taskIds.includes(task.id))) {
      task.status = 'blocked'; task.resumeCondition = 'Answer the saved decision or pending immutable tool approval';
    } else {
      const failed = result.evidence.find(item => !item.passed);
      const diagnosis = workDiagnosis(failed ? 'check_failed' : result.status === 'failed' ? 'task_failed' : 'evidence_missing');
      const reason = failed ? `检查 ${failed.id} 未通过${failed.command?.exitCode != null ? `（退出码 ${failed.command.exitCode}）` : ''}。`
        : result.status === 'failed' ? result.summary : diagnosis.title;
      this.stall(work, task, result.failure?.reason ?? reason, result.failure?.resumeCondition ?? diagnosis.guidance, diagnosis, result.failure?.fingerprint);
    }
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
          run.status = run.revision === work.revision ? 'finished' : 'superseded'; run.outcome = 'interrupted'; run.finishedAt = Date.now(); run.reservedWallTimeMs = 0;
          run.diagnosis = workDiagnosis('interrupted', true); this.saveRun(run);
          if (run.revision === work.revision) {
            const task = work.tasks.find(item => item.id === run.taskId);
            if (task) this.stall(work, task, 'Execution was interrupted; effects are uncertain and were not replayed', 'Inspect the saved worktree and supply new evidence before resuming', run.diagnosis);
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
      if (work.delivery?.direct) throw new AppError('peer_forbidden', 'Direct delivery cannot delegate; use a new revision for a peer review', 409);
      const review = peerReview(parent, targetHarness, prompt);
      if (work.tasks.some(task => task.id === review.id)) return;
      if (parent.kind !== 'implementation' || parent.status !== 'running' || parent.runId !== eventId || work.tasks.length > 61 || work.tasks.filter(task => task.id.startsWith('peer_')).length >= 2) throw new AppError('peer_limit', 'Peer review requires a specific implementation module and is limited to two reviews per revision', 409);
      if (!optionalReviewAllowed(work)) throw new AppError('peer_budget', 'Economy mode reserves required work and does not allow another optional review', 409);
      const remaining = work.tasks.filter(item => item.status !== 'verified' && item.status !== 'running' && item.status !== 'reused').length;
      if (work.usage.runs + remaining + 2 > work.preferences.maxRuns) throw new AppError('peer_budget', 'Insufficient runs for this review, remaining modules and final delivery', 409);
      work.tasks.push(review);
      this.record(work, 'peer_planned', `${targetHarness} 将只读复核 ${parent.title}，有阻断问题时才安排修复：${prompt}`); this.save(work);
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
