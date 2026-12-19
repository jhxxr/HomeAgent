import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../src/runtime/store.js';
import { WorkspaceStore } from '../src/runtime/workspace-store.js';
import { compileModules, plannedWrites, readyWorkspaceTasks, workspaceDependencies } from '../src/runtime/workspace-graph.js';
import { workspaceBudget } from '../src/runtime/workspace-budget.js';
import { recheckTargets, reviewQuality } from '../src/runtime/workspace-quality.js';
import { chooseWorkspaceRoute } from '../src/runtime/workspace-routing.js';
import { workspaceExecutionPrompt } from '../src/server/workspace-execution.js';
import { workCreateSchema, workResultSchema, workRevisionSchema, type Work, type WorkResult, type WorkRun } from '../src/shared/workspace.js';
import type { WorkspaceGitReceipt } from '../src/shared/workspace-git.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function setup() {
  const db = new DatabaseSync(':memory:'), runtime = new RuntimeStore(db), store = new WorkspaceStore(runtime), now = Date.now();
  runtime.upsertScope({ scopeKey: 'runner:project', deviceId: randomUUID(), projectId: 'project', enabled: true, allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: now, updatedAt: now });
  const input = workCreateSchema.parse({ scopeKey: 'runner:project', requestKey: 'handoff', title: 'Deliver a report', goal: 'Usable verified report', plan: 'Implement and verify two modules', acceptanceConditions: [{ id: 'report', text: 'Report is captured', verification: 'artifact', artifactPath: 'report.txt' }], tasks: [{ id: 'report', title: 'Report', instructions: 'Write report', conditionIds: ['report'] }] });
  const pin = (eventId: string) => {
    const run = store.run(eventId)!, work = store.require(run.workId);
    const original = work.nextBaseCommit ?? sha('repository base').slice(0, 40), commitOid = sha(`${work.id}:${work.revision}:base`).slice(0, 40);
    const treeOid = work.published?.commitOid === original ? work.published.treeOid : sha(`tree:${original}`).slice(0, 40);
    const base: WorkspaceGitReceipt = { ref: `refs/homeagent/workspaces/${work.id}/r${work.revision}/base`, commitOid, treeOid, manifestDigest: sha(commitOid),
      manifest: { version: 1, kind: 'base', workId: work.id, revision: work.revision, treeOid, base: { commitOid: original, treeOid } } };
    store.pinBase(eventId, base); return base;
  };
  const claim = () => {
    const event = runtime.claimNextPendingEvent('runner:project')!; assert.ok(event);
    const context = store.start(event, 1000); assert.ok(context); pin(event.id); return { event, ...context, work: store.require(context.work.id) };
  };
  const output = (eventId: string): WorkspaceGitReceipt => {
    const run = store.run(eventId)!, work = store.require(run.workId), task = work.tasks.find(task => task.id === run.taskId)!, base = work.base!;
    const commitOid = sha(eventId).slice(0, 40), treeOid = task.kind === 'planning' ? base.treeOid : task.reviewFor ? work.outputs![task.reviewFor]!.treeOid : sha(`tree:${eventId}`).slice(0, 40);
    const upstream = task.reviewFor ?? task.integrationFor;
    const source = ({ ref, commitOid, treeOid, manifestDigest }: WorkspaceGitReceipt) => ({ ref, commitOid, treeOid, manifestDigest });
    return { ref: `refs/homeagent/workspaces/${work.id}/r${work.revision}/tasks/${task.id}/executions/${run.executionId}`, commitOid, treeOid, manifestDigest: sha(commitOid),
      manifest: { version: 1, kind: 'task', workId: work.id, revision: work.revision, taskId: task.id, executionId: run.executionId, treeOid, base: source(base), input: source(upstream ? work.outputs![upstream]! : base), ...(task.repair ? { resolution: task.repair } : {}) } };
  };
  const finish = (eventId: string, result?: WorkResult, outcome = 'completed', error?: string) => runtime.transaction(() => { runtime.markEvent(eventId, outcome === 'failed' ? 'failed' : 'done', error); return store.finish(eventId, result, outcome, error, result?.status === 'completed' && outcome === 'completed' && store.run(eventId)!.revision === store.require(store.run(eventId)!.workId).revision ? output(eventId) : undefined)!; });
  const deliver = (template?: WorkResult) => {
    const final = claim(); assert.equal(final.task.kind, 'delivery');
    return finish(final.event.id, report(final.work, final.task.id, final.work.acceptanceConditions.map(item => item.id), template ? { evidence: template.evidence } : {}));
  };
  return { db, runtime, store, input, claim, finish, deliver, output, pin };
}
function report(work: Work, taskId = 'report', conditionIds = ['report'], overrides: Record<string, unknown> = {}): WorkResult {
  const content = `Usable artifact from revision ${work.revision}, task ${taskId}`;
  return workResultSchema.parse({ workId: work.id, revision: work.revision, taskId, status: 'completed', summary: 'Report captured and checked',
    artifacts: [{ path: 'report.txt', title: 'Report', mediaType: 'text/plain', contentBase64: Buffer.from(content).toString('base64'), bytes: Buffer.byteLength(content), sha256: sha(content) }],
    evidence: [{ id: 'captured', conditionIds, summary: 'Saved report is available', passed: true, kind: 'file', path: 'report.txt', sha256: sha(content) }], ...overrides });
}

function reviewFixture(t: test.TestContext, options: { multiple?: boolean; maxRuns?: number; strict?: boolean; dependent?: boolean } = {}) {
  const f = setup(); t.after(() => f.db.close());
  const spec = workCreateSchema.parse({ ...f.input, preferences: { recheckFixes: options.strict === false ? undefined : true, maxRuns: options.maxRuns ?? 16 },
    tasks: [{ ...f.input.tasks![0], reviewHarness: 'pi', harness: 'codex', writePaths: ['report.txt'] },
      ...(options.dependent ? [{ id: 'consume', title: 'Consume', instructions: 'Read report', dependsOn: ['report'], writePaths: ['consumer.txt'] }] : [])] });
  const { work } = f.store.create(spec, 'operator'), first = f.claim();
  if (options.multiple) f.store.delegatePeer(first.event.id, 'claude', 'Check the encoding');
  f.finish(first.event.id, report(first.work));
  const vote = (job: ReturnType<typeof f.claim>, findings?: string[], ids?: string[]) => {
    const result = report(job.work, job.task.id, [], { review: findings ? { verdict: 'changes_requested', findings } : { verdict: 'pass' } });
    if (ids) result.evidence = ids.map(id => ({ ...result.evidence[0]!, id }));
    return f.finish(job.event.id, result);
  };
  const correct = () => {
    const job = f.claim(); assert.equal(job.task.integrationFor, 'report');
    return f.finish(job.event.id, report(job.work, job.task.id, ['report'], { summary: 'Restored total and encoding' }));
  };
  return { ...f, id: work.id, vote, correct };
}

test('correction rechecks are opt-in and never spend another run on a passing initial review', t => {
  const f = reviewFixture(t, { maxRuns: 3 });
  assert.equal(workCreateSchema.safeParse({ ...f.input, preferences: { recheckFixes: true } }).success, false);
  assert.equal(workCreateSchema.safeParse({ ...f.input, planning: {}, tasks: undefined, preferences: { recheckFixes: true } }).success, false);
  const accepted = f.vote(f.claim());
  assert.equal(accepted.tasks.some(task => task.recheckOf), false);
  assert.equal(reviewQuality(accepted)?.score, null);
  assert.equal(f.deliver().usage.runs, 3);
  const ordinary = reviewFixture(t, { strict: false });
  ordinary.vote(ordinary.claim(), ['Fix report']);
  const fixed = ordinary.correct();
  assert.equal(fixed.tasks.some(task => task.recheckOf), false);
  assert.equal(reviewQuality(fixed)?.findings[0]?.status, 'unconfirmed');
  assert.equal(reviewQuality(fixed)?.score, null);
  assert.equal(ordinary.deliver().status, 'completed');
});

test('correction rechecks gate consumers on the exact corrected tree, even after restart and replay', t => {
  const f = reviewFixture(t, { dependent: true, multiple: true });
  const review = f.claim(); f.vote(review, ['Restore totals', 'Retain zeros']);
  assert.equal(f.store.require(f.id).tasks.some(item => item.integrationFor), false);
  const second = f.claim(); const planned = f.vote(second);
  assert.equal(planned.tasks.filter(item => item.recheckOf).length, 1);
  const fixed = f.correct(), recheck = fixed.tasks.find(item => item.recheckOf)!;
  assert.equal(recheck.recheckOf, review.task.id); assert.equal(recheck.harness, review.task.harness);
  assert.equal(fixed.tasks.find(item => item.id === 'consume')?.status, 'pending');
  assert.deepEqual(workspaceDependencies(fixed, fixed.tasks.find(item => item.id === 'consume')!), [recheck.id]);
  assert.equal(fixed.delivery, undefined); assert.equal(reviewQuality(fixed)?.score, 0);
  const restored = new WorkspaceStore(f.runtime); restored.recover();
  assert.equal(restored.require(f.id).tasks.find(item => item.recheckOf)?.runId, recheck.runId);
  const job = f.claim();
  const { context, example, prompt } = promptParts(job.work, job.task);
  assert.deepEqual(context.task.recheckTargets, [{ id: 'finding_1', text: 'Restore totals' }, { id: 'finding_2', text: 'Retain zeros' }]);
  assert.equal(example.evidence[0].id, 'finding_1'); assert.match(prompt, /Restored total and encoding/);
  assert.notEqual(job.task.ownerSessionId, review.task.ownerSessionId);
  const incomplete = f.vote(job, undefined, ['finding_1']);
  assert.equal(incomplete.status, 'stalled'); assert.equal(incomplete.outputs?.[job.task.id], undefined);
  assert.equal(reviewQuality(incomplete)?.confirmed, 0);
  assert.equal(f.runtime.pendingScopes().length, 0);
  f.store.resume(f.id, { expectedRevision: 1, requestKey: 'proof', taskIds: [job.task.id], evidence: 'Cite both findings' }, 'operator');
  const retry = f.claim(), passed = f.vote(retry, undefined, ['finding_1', 'finding_2']);
  const quality = reviewQuality(passed)!;
  assert.equal(quality.score, 100); assert.equal(quality.confirmed, 2);
  assert.ok(quality.findings.every(item => item.moduleId === 'report' && item.reviewId === review.task.id && item.checkId === retry.task.id));
  const stale = structuredClone(passed);
  stale.evidence.find(item => item.runId === retry.event.id)!.treeOid = sha('other').slice(0, 40);
  assert.equal(reviewQuality(stale)?.score, 50, 'stale evidence is never counted');
  f.vote(retry, undefined, ['finding_1', 'finding_2']);
  assert.equal(f.store.runs(f.id).filter(item => item.taskId === 'consume').length, 1);
  const consumer = f.claim();
  assert.equal(consumer.task.id, 'consume');
  const handoff = promptParts(consumer.work, consumer.task).context;
  assert.deepEqual(handoff.inputs, [recheck.id]);
  assert.ok(handoff.handoffs.some((item: { summary: string }) => item.summary === 'Restored total and encoding'));
  f.finish(consumer.event.id, report(consumer.work, 'consume', []));
  assert.equal(f.deliver().status, 'completed');
  const revised = f.store.revise(f.id, { requestKey: 'change', expectedRevision: 1, request: 'New column' }, 'operator').work;
  assert.equal(revised.tasks.some(item => item.recheckOf || item.rework), false);
  assert.equal(reviewQuality(revised)?.findings.length, 0);
});

test('a correction recheck cannot pass using an earlier tree or command-only receipt', t => {
  for (const mode of ['old tree', 'command']) {
    const f = reviewFixture(t);
    f.vote(f.claim(), ['Add the missing header']); f.correct();
    const job = f.claim(), output = f.output(job.event.id);
    const result = report(job.work, job.task.id, [], { review: { verdict: 'pass' } });
    result.evidence[0]!.id = 'finding_1';
    if (mode === 'old tree') {
      output.treeOid = job.work.outputs!.report!.treeOid;
      output.manifest.treeOid = output.treeOid;
    } else result.evidence = [{ id: 'finding_1', kind: 'command', conditionIds: [], passed: true, summary: 'command only',
      command: { executable: 'check', args: [], output: 'ok', exitCode: 0 }, sha256: sha('ok') }];
    f.runtime.markEvent(job.event.id, 'done');
    const stopped = f.store.finish(job.event.id, result, 'completed', undefined, output)!;
    assert.equal(stopped.status, 'stalled'); assert.equal(stopped.delivery, undefined);
    assert.equal(reviewQuality(stopped)?.findings[0]?.status, 'incomplete');
    assert.equal(f.runtime.pendingScopes().length, 0);
  }
});

test('a rejected correction invalidates all parallel votes and needs a new writer result before fresh reviewers', t => {
  const f = reviewFixture(t, { multiple: true });
  f.vote(f.claim(), ['Fix total']); f.vote(f.claim(), ['Fix encoding']);
  const fixed = f.correct(), correction = fixed.tasks.find(item => item.integrationFor)!;
  const oldTree = fixed.outputs![correction.id]!.treeOid;
  const a = f.claim(), partial = f.vote(a, undefined, ['finding_1']);
  assert.equal(reviewQuality(partial)?.score, 50);
  const b = f.claim(), rejected = f.vote(b, ['Encoding still incorrect']);
  assert.equal(rejected.status, 'stalled'); assert.equal(rejected.delivery, undefined);
  assert.equal(reviewQuality(rejected)?.confirmed, 0);
  assert.equal(f.runtime.pendingScopes().length, 0);
  assert.equal(rejected.tasks.find(item => item.id === correction.id)?.diagnosis?.code, 'review_unresolved');
  assert.ok(rejected.tasks.filter(item => item.recheckOf).every(item => !item.handoff && !item.ownerSessionId && !rejected.outputs?.[item.id]));
  assert.equal(f.store.run(a.event.id)?.reviewVerdict, 'pass'); assert.equal(f.store.run(b.event.id)?.reviewVerdict, 'changes_requested');
  assert.throws(() => f.store.resume(f.id, { requestKey: 'wrong', expectedRevision: 1, taskIds: [b.task.id], evidence: 'Ignore' }, 'operator'),
    { code: 'resume_conflict' });
  f.store.resume(f.id, { requestKey: 'fix-again', expectedRevision: 1, taskIds: [correction.id], evidence: 'Use UTF-8' }, 'operator');
  const next = f.claim(); assert.equal(next.task.id, correction.id);
  assert.match(workspaceExecutionPrompt(next.work, next.task), /Encoding still incorrect/);
  const output = f.output(next.event.id); output.treeOid = oldTree; output.manifest.treeOid = oldTree;
  f.runtime.markEvent(next.event.id, 'done');
  const unchanged = f.store.finish(next.event.id, report(next.work, next.task.id), 'completed', undefined, output)!;
  assert.equal(unchanged.status, 'stalled'); assert.equal(unchanged.delivery, undefined);
  f.store.resume(f.id, { requestKey: 'fix-actual', expectedRevision: 1, taskIds: [correction.id], evidence: 'Change the encoder and check the bytes' }, 'operator');
  f.correct();
  for (const prior of [a, b]) {
    const check = f.claim(); assert.equal(check.task.id, prior.task.id);
    assert.notEqual(check.task.ownerSessionId, prior.task.ownerSessionId);
    f.vote(check, undefined, recheckTargets(check.work, check.task).map(item => item.id));
  }
  const done = f.deliver(); assert.equal(done.status, 'completed'); assert.equal(reviewQuality(done)?.score, 100);
});

test('correction rechecks cannot be dropped by an engine edit, a client revision or insufficient budget', t => {
  const f = reviewFixture(t, { maxRuns: 4 });
  const stopped = f.vote(f.claim(), ['Fix totals']);
  assert.equal(stopped.status, 'budget_exhausted');
  assert.equal(workspaceBudget(stopped).required, 3); assert.equal(stopped.usage.runs, 2);
  assert.equal(f.runtime.pendingScopes().length, 0);
  const preferences = { ...stopped.preferences, recheckFixes: undefined };
  const update = { expectedRevision: 1, requestKey: 'remove', request: 'Change engine', preferences };
  assert.throws(() => f.store.revise(f.id, { ...update, preferencesOnly: { expectedVersion: 0 } }, 'operator'), { code: 'invalid_preferences' });
  assert.throws(() => f.store.revise(f.id, update, 'mcp:test'), { code: 'operator_required' });
  f.store.increaseBudget(f.id, { expectedRevision: 1, requestKey: randomUUID(), expectedMaxRuns: 4, expectedRuns: 2, maxRuns: 5 });
  f.correct(); f.vote(f.claim(), undefined, ['finding_1']);
  const done = f.deliver(); assert.equal(done.usage.runs, 5); assert.equal(done.status, 'completed');
});

function lessonSource() {
  const f = setup();
  const scope = { ...f.runtime.getScope(f.input.scopeKey)!, rootHash: sha('original root'), permissionRevision: 1 };
  f.runtime.upsertScope(scope);
  f.store.create(f.input, 'operator');
  const first = f.claim();
  f.finish(first.event.id, report(first.work));
  const last = f.claim();
  f.store.route(last.event.id, ['pi'], 'pi');
  const source = f.finish(last.event.id, report(last.work, last.task.id));
  const run = f.store.run(last.event.id)!;
  const lesson = { requestKey: randomUUID(), expectedRevision: 1, deliveryRunId: run.eventId,
    conditionId: 'report', kind: 'repair' as const, note: 'Encode the title as UTF-8.' };
  const next = (path = 'report.txt', optIn = true) => f.store.create(workCreateSchema.parse({ ...f.input, requestKey: randomUUID(),
    acceptanceConditions: [{ id: 'renamed', text: 'New report', verification: 'artifact', artifactPath: path }],
    tasks: [{ ...f.input.tasks![0], conditionIds: ['renamed'] }] }), 'operator', optIn).work;
  return { ...f, lessons: f.store.lessons, source, run, lesson, scope, next };
}

test('project lessons require final matching file evidence, current authority and explicit operator selection', t => {
  const f = lessonSource(); t.after(() => f.db.close());
  const { lessons, source, run, lesson } = f;
  assert.deepEqual(lessons.inspect(source, run)?.eligible, ['report']);
  assert.deepEqual(lessons.inspect(source, { ...run, verified: false })?.eligible, []);
  assert.deepEqual(lessons.inspect(source, { ...run, output: { ...run.output!, manifestDigest: sha('other') } })?.eligible, []);
  assert.deepEqual(lessons.inspect({ ...source, evidence: source.evidence.filter(item => item.runId !== run.eventId) }, run)?.eligible, []);
  const wrong = { ...source, artifacts: source.artifacts.map(file => ({ ...file, sha256: sha('substitute') })) };
  assert.throws(() => lessons.save(wrong, run, lesson), { code: 'lesson_source_changed' });
  assert.throws(() => f.store.create(f.input, 'mcp:client', true), { code: 'operator_required' });
  assert.throws(() => f.store.create(f.input, 'operator', true), { code: 'dedupe_conflict' });
  assert.throws(() => f.store.create(workCreateSchema.parse({ ...f.input, requestKey: 'manual',
    acceptanceConditions: [{ id: 'report', text: 'Review manually' }] }), 'operator', true), { code: 'lesson_check_required' });
  assert.equal(f.store.list().length, 1, 'a rejected opt-in rolls back its new work');
  lessons.save(source, run, lesson);
  const target = f.next(), task = { ...target.tasks[0]!, attempts: 1 };
  const expected = [{ kind: 'repair', conditionId: 'renamed', note: lesson.note }];
  assert.deepEqual(lessons.hints(target, task), expected);
  assert.deepEqual(lessons.hints(f.next('other/report.txt'), task), []);
  assert.deepEqual(lessons.hints(f.next('report.txt', false), task), []);
  assert.deepEqual(lessons.hints(target, { ...task, conditionIds: [] }), []);
  assert.deepEqual(lessons.hints(target, { ...task, kind: 'planning', conditionIds: [] }), expected);
  assert.deepEqual(lessons.hints(target, { ...task, attempts: 2 }), []);
  for (const kind of ['delivery', 'review', 'verification'] as const) assert.deepEqual(lessons.hints(target, { ...task, kind }), []);
  assert.deepEqual(lessons.hints({ ...target, delivery: { taskId: task.id, sourceTaskIds: [] } }, { ...task, kind: 'repair' }), []);
  const redirected = f.next();
  f.store.revise(redirected.id, { requestKey: 'redirect', expectedRevision: 1, request: 'Switch engine',
    preferencesOnly: { expectedVersion: 0 }, preferences: { ...redirected.preferences, preferredHarness: 'pi' } }, 'mcp:client');
  assert.deepEqual(lessons.hints(redirected, task), [], 'a client routing change must not transfer an operator selection');
  assert.deepEqual(lessons.hints(target, task), expected, 'the original project lesson remains available to other selected works');
  for (const change of [{ enabled: false }, { rootHash: sha('other') }, { permissionRevision: 2 }, { updatedAt: f.scope.updatedAt + 1 }, { allowExecution: false }]) {
    f.runtime.upsertScope({ ...f.scope, ...change });
    assert.equal(lessons.inspect(target), undefined);
    assert.deepEqual(lessons.hints(target, task), []);
    assert.throws(() => lessons.save(source, run, lesson), { code: 'lesson_source_changed' });
    assert.throws(() => lessons.revoke(target, lesson.requestKey), { code: 'lesson_not_found' });
  }
  f.runtime.upsertScope({ ...f.scope, permissionRevision: 3 });
  assert.deepEqual(lessons.inspect(f.next())?.entries, []);
});

test('project lessons freeze candidates but respect revocation, expiry and new source or target revisions at dispatch', t => {
  const f = lessonSource(); t.after(() => f.db.close());
  const { lessons, source, run, lesson } = f;
  const save = (note: string) => lessons.save(source, run, { ...lesson, requestKey: randomUUID(), note }).id;
  const one = save('one'), two = save('two'), three = save('three'), four = save('four');
  const target = f.next(), task = { ...target.tasks[0]!, attempts: 1 };
  const hints = () => lessons.hints(target, task).map(item => item.note);
  save('after creation');
  assert.deepEqual(hints(), ['four', 'three', 'two']);
  assert.deepEqual(lessons.inspect(target)?.entries.filter(entry => entry.selected).map(entry => entry.id), [four, three, two, one]);
  lessons.revoke(target, four);
  f.db.prepare('UPDATE project_lessons SET expires_at=1 WHERE id=?').run(three);
  assert.deepEqual(hints(), ['two', 'one']);
  const second = f.next();
  const revised = f.store.revise(second.id, { expectedRevision: 1, requestKey: 'edit', request: 'Second version' }, 'operator').work;
  assert.equal(lessons.inspect(revised)?.enabled, false);
  assert.deepEqual(lessons.hints(second, task), [], 'a stale dispatch cannot use a superseded opt-in');
  f.store.revise(source.id, { expectedRevision: 1, requestKey: 'edit-source', request: 'Change source' }, 'operator');
  assert.deepEqual(hints(), []); assert.deepEqual(lessons.inspect(target)?.entries, []);
  assert.throws(() => lessons.save(source, run, lesson), { code: 'lesson_source_changed' });
});

test('project lessons yield their prompt budget before current requirements or operator material', t => {
  const f = lessonSource(); t.after(() => f.db.close());
  f.lessons.save(f.source, f.run, f.lesson);
  const target = f.next(), task = { ...target.tasks[0]!, attempts: 1 };
  const hints = f.lessons.hints(target, task);
  assert.match(workspaceExecutionPrompt(target, task, true, hints), /projectLessons/);
  target.materials = Array.from({ length: 7 }, (_, i) => ({ title: `Saved ${i}`, content: 'x'.repeat(14500) }));
  const baseline = workspaceExecutionPrompt(target, task);
  assert.ok(Buffer.byteLength(baseline) > 100000);
  assert.equal(workspaceExecutionPrompt(target, task, true, hints), baseline);
});

const modulePlan = (id: string, writePaths: string[], conditionIds: string[] = [], dependsOn: string[] = []) =>
  ({ id, title: `Build ${id}`, instructions: `Implement ${id}`, writePaths, conditionIds, dependsOn });

function promptParts(work: Work, task = work.tasks[0]!) {
  const prompt = workspaceExecutionPrompt(work, task);
  const [rules, json] = prompt.split('Saved authorized work context:\n');
  const example = JSON.parse(rules!.split('\n').find(line => line.startsWith('{"homeagentWork"'))!).homeagentWork;
  return { prompt, rules, example, context: JSON.parse(json!) };
}

test('role-specific workspace prompts keep checks and author handoffs, not session data or upstream command logs', t => {
  const f = setup(); t.after(() => f.db.close());
  const command = { executable: 'verify', args: ['--exact', '保留 参数'] };
  const input = workCreateSchema.parse({ ...f.input, plan: f.input.goal, decisions: [{ question: 'Encoding?', answer: 'UTF-8 only' }],
    acceptanceConditions: [...f.input.acceptanceConditions!, { id: 'check', text: 'Check data', command }],
    tasks: [{ ...f.input.tasks![0], writePaths: ['report.txt'], conditionIds: ['report', 'check'], reviewHarness: 'claude' }] });
  const { work } = f.store.create(input, 'operator');
  const first = f.claim(), writer = promptParts(first.work, first.task);
  assert.equal(writer.prompt.split(input.goal).length, 2, 'the initial goal, plan and requirement share one copy');
  assert.equal(writer.context.decisions[0].answer, 'UTF-8 only');
  assert.deepEqual(writer.context.writePaths, ['report.txt']);
  assert.equal(writer.context.task.writePaths, undefined);
  assert.deepEqual(writer.context.acceptanceConditions, input.acceptanceConditions);
  assert.deepEqual(writer.example.evidence.map((item: { conditionIds: string[] }) => item.conditionIds), [['check'], ['report']]);
  assert.doesNotMatch(writer.prompt, /ownerSessionId|runId|evidenceIds|changes_requested/);
  const output = 'UPSTREAM_PRIVATE_LOG'.repeat(500), result = report(first.work, 'report', ['report'], { summary: 'Report schema v3' });
  result.evidence.push({ id: 'verify', kind: 'command', conditionIds: ['check'], passed: true, summary: 'Verified schema',
    sha256: sha(output), command: { ...command, output, exitCode: 0 } });
  f.finish(first.event.id, result);
  const review = f.claim(), peer = promptParts(review.work, review.task);
  assert.deepEqual(peer.example.review, { verdict: 'pass' });
  assert.deepEqual(peer.example.evidence[0].conditionIds, []);
  assert.equal(peer.example.evidence[0].command, undefined);
  assert.equal(peer.context.handoffs[0].summary, 'Report schema v3');
  assert.deepEqual(peer.context.handoffs[0].conditionIds, ['report', 'check']);
  assert.deepEqual(peer.context.acceptanceConditions, input.acceptanceConditions);
  assert.equal(peer.context.evidence[1].exitCode, 0);
  assert.doesNotMatch(peer.prompt, /UPSTREAM_PRIVATE_LOG|manifestDigest|ownerSessionId|runId|sha256/);
  assert.equal(f.store.require(work.id).evidence[1]?.command?.output, output, 'only the prompt is compacted');
  f.finish(review.event.id, report(review.work, review.task.id, [], { summary: 'Checked column order', review: { verdict: 'pass' } }));
  const delivery = f.claim(), final = promptParts(delivery.work, delivery.task);
  assert.deepEqual(final.context.handoffs.map((item: { summary: string }) => item.summary), ['Report schema v3', 'Checked column order']);
  assert.deepEqual(final.context.acceptanceConditions, input.acceptanceConditions);
  assert.match(final.rules!, /Verify ALL/);
  assert.doesNotMatch(final.prompt, /UPSTREAM_PRIVATE_LOG/);
});

test('handoffs keep all requirement text but send literal check arguments only to their owners and whole-work roles', t => {
  const f = setup(); t.after(() => f.db.close());
  const goal = 'Export a report without changing unrelated input files. '.repeat(30).trim();
  const command = { executable: 'other_stage_validator', args: ['--literal', 'a b', '参数'.repeat(1100)] };
  const input = workCreateSchema.parse({ ...f.input, goal, plan: goal,
    acceptanceConditions: [...f.input.acceptanceConditions!, { id: 'validate', text: 'Preserve the export format', command }],
    tasks: [{ ...f.input.tasks![0], instructions: goal, reviewHarness: 'pi' },
      { id: 'test', title: 'Test', instructions: 'Check the export', dependsOn: ['report'], conditionIds: ['validate'] }] });
  const { work } = f.store.create(input, 'operator');
  const before = structuredClone(work);
  const first = work.tasks[0]!, second = work.tasks[1]!, peer = work.tasks.find(task => task.reviewFor)!;
  const writer = promptParts(work, first);
  assert.equal(writer.prompt.split(goal).length, 2); assert.equal(writer.context.task.instructionsFrom, 'goal');
  assert.deepEqual(writer.context.acceptanceConditions, f.input.acceptanceConditions);
  assert.deepEqual(writer.context.otherModuleRequirements, [{ id: 'validate', text: 'Preserve the export format' }]);
  assert.doesNotMatch(writer.prompt, /other_stage_validator|--literal/);
  assert.deepEqual(promptParts(work, peer).context.acceptanceConditions, f.input.acceptanceConditions);
  const validator = promptParts(work, second);
  assert.deepEqual(validator.context.acceptanceConditions[0].command, command);
  assert.equal(validator.context.otherModuleRequirements[0].artifactPath, 'report.txt');
  const overall = { ...work, planning: { reviewHarness: 'pi' as const } };
  const final = { ...second, id: '__delivery', kind: 'delivery' as const, conditionIds: ['report', 'validate'] };
  for (const turn of [
    promptParts(overall, { ...first, id: '__plan', kind: 'planning', conditionIds: [] }),
    promptParts(overall, peer), promptParts(work, final),
    promptParts({ ...work, delivery: { taskId: 'repair', sourceTaskIds: ['test'] } }, { ...final, id: 'repair', kind: 'repair' }),
  ]) {
    assert.deepEqual(turn.context.acceptanceConditions, work.acceptanceConditions);
    assert.equal(turn.context.otherModuleRequirements, undefined);
  }
  assert.deepEqual(work, before, 'projection never rewrites the work or Runner checks');
});

test('handoff receipt samples are bounded, fair across inputs and independent of sibling completion order', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(workCreateSchema.parse({ ...f.input, tasks: [
    modulePlan('schema', ['schema.txt']), modulePlan('data', ['data.txt']), modulePlan('report', ['report.txt'], ['report'], ['schema', 'data']),
  ] }), 'operator');
  for (const owner of work.tasks.slice(0, 2)) {
    owner.status = 'verified'; owner.runId = randomUUID();
    owner.handoff = { summary: `Verified ${owner.id}`, artifactIds: [] };
    for (let i = 0; i < 24; i++) {
      const path = `${owner.id}/file-${i}.txt`, id = randomUUID();
      if (i < 12) {
        owner.handoff.artifactIds.push(id);
        work.artifacts.push({ id, taskId: owner.id, workId: work.id, revision: 1, path, title: path, mediaType: 'text/plain', bytes: 4, sha256: sha(path), createdAt: 1 });
      }
      work.evidence.push({ id, revision: 1, taskId: owner.id, runId: owner.runId, conditionIds: [], kind: 'file', path,
        summary: i === 0 ? owner.handoff.summary : '报告😀'.repeat(400), passed: true, createdAt: 1, sha256: sha(path) });
    }
  }
  work.evidence.unshift({ ...work.evidence[0]!, summary: 'STALE_REVISION', revision: 2 },
    { ...work.evidence[0]!, summary: 'STALE_ATTEMPT', runId: randomUUID() });
  const task = work.tasks[2]!, before = promptParts(work, task);
  assert.deepEqual(before.context.inputs, ['schema', 'data']);
  for (const [name, limit] of [['artifacts', 4096], ['evidence', 8192]] as const) {
    const records = before.context[name];
    assert.deepEqual(records.slice(0, 2).map((row: { taskId: string }) => row.taskId), ['schema', 'data']);
    assert.ok(records.length <= 24 && Buffer.byteLength(JSON.stringify(records)) <= limit);
  }
  assert.equal(before.context.evidence[0].summary, undefined);
  assert.match(before.context.evidence[2].summary, /…$/);
  assert.doesNotMatch(before.prompt, /STALE_|�/);
  work.evidence = [...work.evidence.slice(26), ...work.evidence.slice(0, 26)];
  work.artifacts = [...work.artifacts.slice(12), ...work.artifacts.slice(0, 12)];
  assert.equal(promptParts(work, task).prompt, before.prompt);
  assert.equal(work.evidence.length, 50); assert.equal(work.evidence[1]?.summary, '报告😀'.repeat(400));
});

test('budget pressure drops optional receipts before summaries and never removes a located artifact, verdict or required input', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(f.input, 'operator');
  const parent = work.tasks[0]!, summary = '接口说明'.repeat(1500), verdict = { verdict: 'changes_requested' as const, findings: ['report.txt: restore the final column'] };
  parent.status = 'verified'; parent.runId = randomUUID(); parent.handoff = { summary, artifactIds: [] };
  const peer = { ...parent, id: 'peer_test', kind: 'review' as const, reviewFor: parent.id, runId: randomUUID(), handoff: { summary: 'Blocking', review: verdict, artifactIds: [] } };
  const fix = { ...parent, id: 'integrate_test', kind: 'integration' as const, status: 'running' as const, integrationFor: parent.id, dependsOn: [peer.id], handoff: undefined };
  work.tasks.push(peer, fix);
  const artifactId = randomUUID();
  work.artifacts.push({ id: artifactId, workId: work.id, taskId: parent.id, revision: 1, title: 'Located', path: 'prior.txt', mediaType: 'text/plain', bytes: 1, sha256: sha('a'), createdAt: 1 });
  work.revision = 2;
  work.revisions.push({ number: 2, request: 'Only fix this column', locator: { artifactId, location: 'column 2' }, source: 'operator', createdAt: 2 });
  work.materials = Array.from({ length: 5 }, (_, i) => ({ title: `Data ${i}`, content: 'x'.repeat(16000) }));
  work.evidence = Array.from({ length: 24 }, (_, i) => ({ id: `e${i}`, taskId: parent.id, revision: 2, runId: parent.runId!, kind: 'file', path: 'report.txt', conditionIds: [], passed: true, createdAt: 2, sha256: sha('abc'), summary: 'y'.repeat(2000) }));
  const first = promptParts(work, fix);
  assert.equal(first.context.evidence, undefined);
  assert.equal(first.context.handoffs[0].summary, summary);
  work.materials.push({ title: 'Extra', content: 'z'.repeat(16000) });
  const reduced = promptParts(work, fix);
  assert.ok(Buffer.byteLength(reduced.prompt) <= 110000);
  assert.match(reduced.context.handoffs[0].summary, /…$/);
  assert.deepEqual(reduced.context.handoffs[1].review, verdict);
  assert.deepEqual(reduced.context.acceptanceConditions, work.acceptanceConditions);
  assert.deepEqual(reduced.context.materials, work.materials);
  assert.equal(reduced.context.requirement.request, 'Only fix this column');
  assert.equal(reduced.context.locatedArtifact.path, 'prior.txt');
  work.materials.push({ title: 'Too large', content: 'z'.repeat(16000) });
  assert.throws(() => workspaceExecutionPrompt(work, fix), { code: 'work_context_limit' });
});

const planResult = (work: Work, modules: unknown[]) => workResultSchema.parse({
  workId: work.id, taskId: '__plan', revision: work.revision, status: 'completed', summary: 'Use the shared export contract',
  modules, evidence: [], artifacts: [],
});

test('economy folds only a private chain in an automatic plan, preserves instructions, raw receipt and required review across reload', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: undefined, planning: { reviewHarness: 'pi' },
    preferences: { economy: true, maxRuns: 4 } });
  const { work } = f.store.create(input, 'operator');
  assert.deepEqual(workspaceBudget(work), { remaining: 4, required: 4, spare: 0, concurrency: 1 });
  const plan = f.claim();
  assert.match(workspaceExecutionPrompt(plan.work, plan.task), /Economy: aim for 1/);
  const modules = [modulePlan('draft', ['report.txt']), modulePlan('format', ['report.txt']),
    modulePlan('report', ['report.txt'], ['report'], ['format'])];
  const expanded = f.finish(plan.event.id, planResult(plan.work, modules));
  assert.equal(expanded.planning?.mergedSteps, 2);
  assert.deepEqual(expanded.tasks.map(task => task.kind), ['implementation', 'review']);
  const stored = new WorkspaceStore(f.runtime);
  assert.deepEqual(stored.require(work.id).planning, expanded.planning);
  assert.equal(stored.result(work.id, plan.event.id).result.modules.length, 3);
  const first = f.claim(); assert.equal(first.task.id, 'report');
  assert.deepEqual(first.task.conditionIds, ['report']); assert.deepEqual(first.task.writePaths, ['report.txt']);
  assert.deepEqual(workspaceDependencies(first.work, first.task), []);
  assert.match(first.task.instructions, /Implement draft[\s\S]*Implement format[\s\S]*Implement report/);
  assert.throws(() => f.store.delegatePeer(first.event.id, 'pi', 'Duplicate review'), { code: 'peer_budget' });
  f.finish(first.event.id, report(first.work));
  const peer = f.claim(); assert.equal(peer.task.harness, 'pi'); assert.equal(peer.task.reviewFor, 'report');
  f.finish(peer.event.id, report(peer.work, peer.task.id, [], { review: { verdict: 'pass' } }));
  const done = f.deliver();
  assert.equal(done.status, 'completed'); assert.equal(done.usage.runs, 4); assert.equal(workspaceBudget(done).required, 0);
  assert.ok(done.evidence.some(item => item.runId === done.delivery?.runId && item.passed));
});

test('economy does not collapse manual plans, branches, different write scopes or separately assigned checks', t => {
  const f = setup(); t.after(() => f.db.close());
  const first = modulePlan('draft', ['report.txt']), last = modulePlan('report', ['report.txt'], ['report'], ['draft']);
  const { work } = f.store.create(workCreateSchema.parse({ ...f.input, tasks: [first, last], preferences: { economy: true } }), 'operator');
  assert.deepEqual(work.tasks.map(item => item.id), ['draft', 'report']);
  const compile = (modules: unknown[], owner = work) => compileModules(owner, planResult(owner, modules).modules!);
  assert.equal(compile([first, last], { ...work, preferences: f.input.preferences }).length, 2);
  assert.equal(compile([first, last, modulePlan('other', ['other.txt'], [], ['draft'])]).length, 3);
  assert.equal(compile([modulePlan('draft', ['docs']), modulePlan('report', ['docs/file'], ['report'])]).length, 2);
  assert.equal(compile([modulePlan('draft', []), modulePlan('report', [], ['report'], ['draft'])]).length, 2);
  assert.equal(compile([{ ...first, instructions: 'x'.repeat(8000) }, last]).length, 2);
  const separate = { ...work, acceptanceConditions: [...work.acceptanceConditions, { ...work.acceptanceConditions[0]!, id: 'checked' }] };
  assert.equal(compile([{ ...first, conditionIds: ['checked'] }, last], separate).length, 2);
  assert.throws(() => compile([{ ...first, conditionIds: ['report'] }, last]), { code: 'invalid_plan' });
  assert.throws(() => compile([{ ...first, dependsOn: ['report'] }, last]), { code: 'invalid_plan' });
  const upstream = modulePlan('data', ['data.txt']);
  const folded = compile([upstream, { ...first, dependsOn: ['data'] }, last]);
  assert.deepEqual(folded.map(item => [item.id, item.dependsOn]), [['data', []], ['report', ['data']]]);
});

test('economy preflights a cumulative allowance without mutating persisted work and reserves the final check', t => {
  const f = setup(); t.after(() => f.db.close());
  const tasks = [modulePlan('draft', ['draft.txt']), modulePlan('report', ['report.txt'], ['report'])];
  const input = (maxRuns: number) => workCreateSchema.parse({ ...f.input, tasks, preferences: { maxRuns, economy: true } });
  assert.throws(() => f.store.create(input(2), 'operator'), { code: 'work_budget_shortfall' });
  assert.equal(f.store.list().length, 0); assert.equal(f.runtime.pendingScopes().length, 0);
  const { work } = f.store.create(input(3), 'operator');
  const first = f.claim(); assert.equal(workspaceBudget(first.work).concurrency, 1);
  assert.equal(first.work.tasks.filter(item => item.status === 'queued').length, 0);
  assert.doesNotMatch(workspaceExecutionPrompt(first.work, first.task), /ha_delegate_peer/);
  assert.throws(() => f.store.delegatePeer(first.event.id, 'pi', 'extra'), { code: 'peer_budget' });
  f.finish(first.event.id, report(first.work, first.task.id, []));
  const next = f.claim(); f.finish(next.event.id, report(next.work));
  const done = f.deliver(); assert.equal(done.status, 'completed'); assert.equal(done.usage.runs, 3);
  const before = f.store.require(work.id);
  const revision = { requestKey: 'again', expectedRevision: 1, request: 'Refresh both files' };
  assert.throws(() => f.store.revise(work.id, revision, 'operator'), { code: 'work_budget_shortfall' });
  assert.throws(() => f.store.revise(work.id, { ...revision, preferences: input(7).preferences }, 'mcp:test'), { code: 'operator_required' });
  assert.deepEqual(f.store.require(work.id), before);
  const revised = f.store.revise(work.id, { ...revision, preferences: input(7).preferences }, 'operator').work;
  assert.deepEqual(workspaceBudget(revised), { remaining: 4, required: 3, spare: 1, concurrency: 2 });
  assert.throws(() => f.store.revise(work.id, { ...revision, requestKey: 'prefs', expectedRevision: 2,
    preferencesOnly: { expectedVersion: 0 }, preferences: { ...revised.preferences, economy: undefined } }, 'mcp:test'), { code: 'invalid_preferences' });
});

test('economy keeps independent work parallel with room and permits only one funded discretionary review', t => {
  for (const maxRuns of [4, 5]) {
    const f = setup(); t.after(() => f.db.close());
    const input = workCreateSchema.parse({ ...f.input, preferences: { economy: true, maxRuns, maxConcurrentTasks: 4 },
      tasks: [modulePlan('draft', ['draft.txt']), modulePlan('report', ['report.txt'], ['report'])] });
    f.store.create(input, 'operator');
    const first = f.claim();
    assert.equal(first.work.tasks.filter(item => item.status === 'queued').length, 1);
    const request = () => f.store.delegatePeer(first.event.id, 'pi', 'check the draft');
    if (maxRuns === 4) assert.throws(request, { code: 'peer_budget' });
    else {
      assert.match(workspaceExecutionPrompt(first.work, first.task), /ha_delegate_peer/);
      request(); request();
      assert.throws(() => f.store.delegatePeer(first.event.id, 'claude', 'another'), { code: 'peer_budget' });
      assert.equal(f.store.require(first.work.id).tasks.filter(task => task.reviewFor).length, 1);
    }
  }
  const f = setup(); t.after(() => f.db.close());
  f.store.create(workCreateSchema.parse({ ...f.input, preferences: { economy: true } }), 'operator');
  const solo = f.claim();
  assert.throws(() => f.store.delegatePeer(solo.event.id, 'pi', 'unnecessary'), { code: 'peer_budget' });
});

test('economy stops before spending the last delivery slot on an unfunded correction', t => {
  const f = setup(); t.after(() => f.db.close());
  f.store.create(workCreateSchema.parse({ ...f.input, preferences: { economy: true, maxRuns: 3 },
    tasks: [{ ...f.input.tasks![0], reviewHarness: 'pi' }] }), 'operator');
  const first = f.claim(); f.finish(first.event.id, report(first.work));
  const peer = f.claim();
  const stopped = f.finish(peer.event.id, report(peer.work, peer.task.id, [], { review: { verdict: 'changes_requested', findings: ['Restore missing data'] } }));
  assert.equal(stopped.status, 'budget_exhausted'); assert.equal(stopped.usage.runs, 2);
  assert.deepEqual(workspaceBudget(stopped), { remaining: 1, required: 2, spare: -1, concurrency: 1 });
  assert.equal(stopped.published, undefined); assert.equal(f.runtime.pendingScopes().length, 0);
  assert.ok(stopped.tasks.some(item => item.integrationFor === 'report' && item.status === 'pending'));
  const budget = { requestKey: randomUUID(), expectedRevision: 1, expectedMaxRuns: 3, expectedRuns: 2, maxRuns: 4 };
  assert.throws(() => f.store.increaseBudget(stopped.id, { ...budget, expectedRuns: 1 }), { code: 'budget_conflict' });
  assert.throws(() => f.store.increaseBudget(stopped.id, { ...budget, maxRuns: 101 }));
  const resumed = f.store.increaseBudget(stopped.id, budget).work;
  assert.equal(resumed.revision, 1); assert.equal(resumed.preferencesVersion, 1);
  assert.deepEqual(resumed.outputs, stopped.outputs);
  assert.equal(resumed.usage.runs, 2); assert.equal(f.store.increaseBudget(stopped.id, budget).inserted, false);
  assert.throws(() => f.store.increaseBudget(stopped.id, { ...budget, maxRuns: 9 }), { code: 'dedupe_conflict' });
  const fix = f.claim(); assert.equal(fix.task.integrationFor, 'report');
  f.finish(fix.event.id, report(fix.work, fix.task.id));
  const done = f.deliver(); assert.equal(done.status, 'completed'); assert.equal(done.usage.runs, 4);
  assert.equal(done.tasks.find(task => task.reviewFor)?.attempts, 1);
  const extended = f.store.increaseBudget(stopped.id, { ...budget, requestKey: randomUUID(), expectedMaxRuns: 4, expectedRuns: 4, maxRuns: 8 }).work;
  assert.equal(extended.status, 'completed'); assert.deepEqual(extended.published, done.published);
  assert.equal(f.runtime.pendingScopes().length, 0);
});

function failoverWork(t: test.TestContext, options: { maxRuns?: number; fixed?: boolean; noOpt?: boolean; planning?: boolean } = {}) {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input,
    preferences: { allowedHarnesses: ['codex', 'pi'], routing: 'adaptive', failover: options.noOpt ? undefined : true, maxRuns: options.maxRuns ?? 5 },
    ...(options.planning ? { planning: {}, tasks: undefined } : options.fixed ? { tasks: [{ ...f.input.tasks![0], harness: 'codex' }] } : {}),
  });
  const { work } = f.store.create(input, 'operator'), first = f.claim();
  f.store.route(first.event.id, ['codex', 'pi'], 'codex');
  const offer = { preferencesVersion: 0, scopeVersion: f.runtime.getScope(work.scopeKey)!.updatedAt, safety: 'not_started' as const, available: ['pi' as const] };
  const fail = (eventId = first.event.id, data: Parameters<WorkspaceStore['finish']>[7] = offer, cause: 'network' | 'engine_unavailable' = 'engine_unavailable') =>
    f.runtime.transaction(() => {
      f.runtime.markEvent(eventId, 'failed', 'test');
      return f.store.finish(eventId, undefined, 'failed', { code: cause }, undefined, undefined,
        cause === 'network' ? { kind: 'adapter', adapterMs: 50, promptBytes: 100 } : { kind: 'runner' }, data)!;
    });
  return { ...f, work, first, offer, fail };
}

test('failover is durable and once-only; replay cannot double-charge, requeue or overwrite a successful replacement', t => {
  const f = failoverWork(t);
  const queued = f.fail(), old = f.store.run(f.first.event.id)!;
  assert.equal(old.outcome, 'failed'); assert.equal(old.failover?.to, 'pi'); assert.equal(old.route?.harness, 'codex');
  assert.equal(queued.tasks[0]?.status, 'queued'); assert.equal(queued.usage.runs, 1);
  assert.notEqual(queued.tasks[0]?.ownerSessionId, f.first.task.ownerSessionId);
  const restored = new WorkspaceStore(f.runtime); restored.recover();
  assert.equal(restored.require(f.work.id).tasks[0]?.runId, queued.tasks[0]?.runId);
  assert.equal(f.fail().usage.runs, 1); assert.equal(restored.runs(f.work.id).length, 2);
  const next = f.claim();
  assert.equal(restored.route(next.event.id, ['codex', 'pi'], 'codex').reason, 'failover');
  assert.equal(restored.route(next.event.id, ['codex', 'pi'], 'codex').harness, 'pi');
  f.finish(next.event.id, report(next.work));
  const done = f.deliver();
  assert.equal(done.status, 'completed'); assert.equal(done.usage.runs, 3);
  assert.equal(f.fail().status, 'completed'); assert.equal(restored.runs(f.work.id).length, 3);
  assert.equal(restored.require(f.work.id).history.filter(item => item.kind === 'engine_failover').length, 1);
});

test('failover never loops or crosses permissions, changed preferences, assignments, reports or reserved run slots', t => {
  const f = failoverWork(t);
  f.fail(); const next = f.claim(); f.store.route(next.event.id, ['pi', 'codex'], 'codex');
  const stopped = f.fail(next.event.id, { ...f.offer, available: ['codex'] });
  assert.equal(stopped.status, 'stalled'); assert.equal(stopped.usage.runs, 2);
  assert.equal(f.runtime.pendingScopes().length, 0);
  for (const setup of [{ fixed: true }, { noOpt: true }, { maxRuns: 2 }]) {
    const test = failoverWork(t, setup);
    assert.equal(test.fail().status, 'stalled');
    assert.equal(test.store.runs(test.work.id).length, 1);
  }
  for (const change of [{ preferencesVersion: 1 }, { scopeVersion: 0 }, { available: [] }, { available: ['claude' as const] }]) {
    const test = failoverWork(t);
    assert.equal(test.fail(test.first.event.id, { ...test.offer, ...change }).status, 'stalled');
    assert.equal(test.runtime.pendingScopes().length, 0);
  }
  const writer = failoverWork(t);
  const unsafe = writer.fail(writer.first.event.id, { ...writer.offer, safety: 'unchanged_plan' }, 'network');
  assert.equal(unsafe.status, 'stalled'); assert.equal(unsafe.tasks[0]!.diagnosis?.requiresInspection, true);
  const budget = failoverWork(t, { planning: true, maxRuns: 3 });
  assert.equal(budget.fail(budget.first.event.id, { ...budget.offer, safety: 'unchanged_plan' }, 'network').status, 'stalled');
  const changed = failoverWork(t);
  changed.fail();
  const binding = changed.runtime.getScope(changed.work.scopeKey)!;
  changed.runtime.upsertScope({ ...binding, updatedAt: binding.updatedAt + 1 });
  const replacement = changed.claim();
  assert.throws(() => changed.store.route(replacement.event.id, ['codex', 'pi'], 'codex'), { code: 'permissions_changed' });
});

test('adding runs does not clear an uncertain execution, retry a stalled owner or bypass inspection', t => {
  const f = setup(); t.after(() => f.db.close());
  f.store.create(workCreateSchema.parse({ ...f.input, preferences: { economy: true, maxRuns: 2 } }), 'operator');
  const first = f.claim(); const stopped = f.finish(first.event.id, undefined, 'failed', 'Lost transport');
  assert.equal(stopped.status, 'budget_exhausted');
  const result = f.store.increaseBudget(stopped.id, { requestKey: randomUUID(), expectedRevision: 1, expectedRuns: 1,
    expectedMaxRuns: 2, maxRuns: 4 }).work;
  assert.equal(result.status, 'stalled'); assert.equal(f.runtime.pendingScopes().length, 0);
  assert.deepEqual(result.tasks[0]!.diagnosis, stopped.tasks[0]!.diagnosis);
  assert.throws(() => f.store.resume(stopped.id, { requestKey: 'retry', expectedRevision: 1, taskIds: ['report'], evidence: 'retry' }, 'operator'),
    { code: 'inspection_required' });
});

function publishedModules(t: test.TestContext, modules: ReturnType<typeof modulePlan>[], automatic = false, maxRuns = 30) {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(workCreateSchema.parse({ ...f.input, preferences: { maxRuns },
    tasks: automatic ? undefined : modules, ...(automatic ? { planning: {} } : {}) }), 'operator');
  if (automatic) {
    const plan = f.claim(); f.finish(plan.event.id, planResult(plan.work, modules));
  }
  const execute = () => {
    const job = f.claim(); assert.equal(job.task.kind, 'implementation');
    return f.finish(job.event.id, report(job.work, job.task.id, job.task.conditionIds));
  };
  for (const _ of modules) execute();
  f.deliver();
  const published = f.store.require(work.id);
  assert.equal(published.status, 'completed');
  return { ...f, id: work.id, published, execute };
}

test('targeted changes propagate through overlapping writers and their downstream dependents, not independent or upstream modules', t => {
  const f = publishedModules(t, [
    modulePlan('contract', ['types.ts']), modulePlan('api', ['src/api'], [], ['contract']),
    modulePlan('csv', ['src/API/export.ts']), modulePlan('page', ['web'], [], ['api']),
    modulePlan('independent', ['report.txt'], ['report']),
  ]);
  const input = { requestKey: 'delta', expectedRevision: 1, request: 'Update the CSV format', affectedTaskIds: ['csv'] };
  const updated = f.store.revise(f.id, input, 'operator').work;
  assert.deepEqual(updated.incremental?.affectedTaskIds, ['api', 'csv', 'page']);
  assert.deepEqual(updated.incremental?.reusedTaskIds, ['contract', 'independent']);
  assert.equal(updated.tasks.find(item => item.id === 'api')!.status, 'queued');
  assert.deepEqual(workspaceDependencies(updated, updated.tasks.find(item => item.id === 'api')!), []);
  assert.deepEqual(workspaceDependencies(updated, updated.tasks.find(item => item.id === 'csv')!), ['api']);
  assert.equal(updated.nextBaseCommit, f.published.published!.commitOid);
  assert.equal(f.store.revise(f.id, input, 'operator').inserted, false);
  assert.equal(f.store.runs(f.id).filter(item => item.revision === 2).length, 1);
  const stale = f.claim();
  const wrong = structuredClone(stale.work.base!); wrong.treeOid = sha('wrong tree').slice(0, 40);
  assert.throws(() => f.store.pinBase(stale.event.id, wrong), { code: 'work_base_binding' });
  f.finish(stale.event.id, report(stale.work, stale.task.id, [])); f.execute();
  const finalReady = f.execute();
  assert.deepEqual(finalReady.delivery?.sourceTaskIds, ['csv', 'page']);
  const final = f.claim();
  assert.deepEqual(plannedWrites(final.work, final.task), ['src/api', 'src/API/export.ts', 'web']);
  assert.equal(final.work.outputs?.contract, undefined); assert.equal(final.work.outputs?.independent, undefined);
  assert.equal(final.work.tasks.find(item => item.id === 'contract')!.ownerSessionId, undefined);
  assert.deepEqual(final.task.conditionIds, ['report']);
  const noNewProof = f.finish(final.event.id, report(final.work, final.task.id, []));
  assert.equal(noNewProof.status, 'stalled'); assert.equal(noNewProof.published?.commitOid, f.published.published?.commitOid);
  assert.equal(noNewProof.artifacts.some(item => item.published && item.revision === 2), false);
});

test('a targeted change skips planning and may be repeated against the newly verified snapshot, including after restart', t => {
  const f = publishedModules(t, [modulePlan('api', ['api']), modulePlan('report', ['report.txt'], ['report'], ['api'])], true);
  for (const expectedRevision of [1, 2]) {
    const store = new WorkspaceStore(f.runtime);
    const previous = store.require(f.id);
    const next = store.revise(f.id, { requestKey: `delta${expectedRevision}`, expectedRevision, request: 'Change report', affectedTaskIds: ['report'] }, 'operator').work;
    assert.equal(next.incremental?.via, 'targeted'); assert.equal(next.incremental?.commitOid, previous.published?.commitOid);
    assert.deepEqual(next.tasks.map(item => item.status), ['reused', 'queued']);
    assert.equal(next.tasks.some(item => item.kind === 'planning'), false);
    f.execute(); const delivered = f.deliver();
    assert.equal(delivered.status, 'completed'); assert.equal(delivered.usage.runs, previous.usage.runs + 2);
    assert.equal(delivered.base?.treeOid, previous.published?.treeOid);
    assert.notEqual(delivered.delivery?.runId, previous.delivery?.runId);
    assert.ok(delivered.evidence.some(item => item.runId === delivered.delivery?.runId && item.revision === delivered.revision));
  }
});

test('planner can propose a subset only from a published, structurally unchanged request, or return a full graph', t => {
  const modules = [modulePlan('source', ['src']), modulePlan('report', ['report.txt'], ['report'], ['source'])];
  const f = publishedModules(t, modules, true);
  const next = f.store.revise(f.id, { requestKey: 'delta', expectedRevision: 1, request: 'Use larger type' }, 'operator').work;
  assert.equal(next.planning?.baseline?.revision, 1);
  const planner = f.claim();
  assert.match(workspaceExecutionPrompt(planner.work, planner.task), /previousDelivery/);
  assert.doesNotMatch(workspaceExecutionPrompt(planner.work, planner.task, false), /previousDelivery/);
  const subset = workResultSchema.parse({ ...planResult(next, modules), modules: undefined, affectedTaskIds: ['report'] });
  const allocated = f.finish(planner.event.id, subset);
  assert.deepEqual(allocated.incremental?.reusedTaskIds, ['source']);
  assert.equal(allocated.planning?.baseline, undefined); assert.equal(allocated.incremental?.via, 'planner');
  f.execute(); f.deliver();
  const changed = f.store.revise(f.id, { requestKey: 'global', expectedRevision: 2, request: 'New compliance constraints', constraints: ['No network'] }, 'operator').work;
  assert.equal(changed.planning?.baseline, undefined);
  const global = f.claim();
  assert.equal(f.finish(global.event.id, { ...subset, revision: 3 }).status, 'stalled');
  f.store.resume(f.id, { expectedRevision: 3, requestKey: 'retry', evidence: 'Rebuild the graph', taskIds: ['__plan'] }, 'operator');
  const retry = f.claim(), all = f.finish(retry.event.id, planResult(retry.work, modules));
  assert.equal(all.incremental, undefined); assert.equal(all.tasks[0]!.status, 'queued');
});

test('invalid, unscoped or over-budget incremental requests fail before mutating accepted work', t => {
  const f = publishedModules(t, [modulePlan('api', ['a']), modulePlan('report', ['b'], ['report'], ['api'])], false, 5);
  const input = { requestKey: 'delta', expectedRevision: 1, request: 'Update API', affectedTaskIds: ['api'] };
  for (const invalid of [{ ...input, affectedTaskIds: ['missing'] }, input]) {
    assert.throws(() => f.store.revise(f.id, invalid, 'operator'), { code: 'invalid_plan' });
    assert.deepEqual(f.store.require(f.id), f.published);
  }
  assert.throws(() => workRevisionSchema.parse({ ...input, constraints: ['new policy'] }));
  assert.throws(() => workRevisionSchema.parse({ ...input, affectedTaskIds: [] }));
  const other = setup(); t.after(() => other.db.close());
  const old = other.store.create(other.input, 'operator').work, first = other.claim();
  other.finish(first.event.id, report(first.work)); other.deliver();
  assert.throws(() => other.store.revise(old.id, { ...input, affectedTaskIds: ['report'] }, 'operator'), { code: 'incremental_unavailable' });
});

test('engine preferences are independently fenced, idempotent and leave delivered work and active sessions intact', t => {
  const f = publishedModules(t, [modulePlan('report', ['report.txt'], ['report'])]);
  const original = f.published;
  const input = { requestKey: 'engine', expectedRevision: 1, request: 'Adjust routing', preferencesOnly: { expectedVersion: 0 },
    preferences: { ...original.preferences, routing: 'adaptive' as const } };
  const saved = f.store.revise(f.id, input, 'operator').work;
  assert.equal(saved.revision, 1); assert.equal(saved.preferencesVersion, 1); assert.equal(saved.status, 'completed');
  assert.deepEqual(saved.published, original.published); assert.deepEqual(saved.tasks, original.tasks);
  assert.deepEqual(saved.usage, original.usage); assert.equal(f.store.runs(f.id).length, 2);
  assert.equal(f.store.revise(f.id, input, 'operator').inserted, false);
  assert.throws(() => f.store.revise(f.id, { ...input, requestKey: 'stale' }, 'operator'), { code: 'preferences_conflict' });
  assert.throws(() => f.store.revise(f.id, { ...input, requestKey: 'limits', preferencesOnly: { expectedVersion: 1 }, preferences: { ...input.preferences, maxRuns: 100 } }, 'operator'), { code: 'invalid_preferences' });
  const changed = f.store.revise(f.id, { requestKey: 'delta', request: 'Report only', expectedRevision: 1, affectedTaskIds: ['report'] }, 'operator').work;
  const running = f.claim(); const first = f.store.route(running.event.id, ['pi', 'codex'], 'codex');
  f.store.revise(f.id, { ...input, expectedRevision: changed.revision, preferencesOnly: { expectedVersion: 1 }, requestKey: 'during', preferences: { ...original.preferences, preferredHarness: 'pi' } }, 'operator');
  assert.deepEqual(f.store.route(running.event.id, ['pi', 'codex'], 'pi'), first);
  assert.equal(f.store.run(running.event.id)?.status, 'running');
  f.finish(running.event.id, report(running.work)); const final = f.claim();
  assert.equal(f.store.route(final.event.id, ['pi', 'codex'], 'codex').harness, 'pi');
});

test('work metrics belong only to the first routed settlement and cannot be self-certified or replayed', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(f.input, 'operator'), first = f.claim();
  f.store.route(first.event.id, ['pi'], 'pi');
  const result = report(first.work), output = f.output(first.event.id);
  const metrics = { kind: 'adapter' as const, adapterMs: 12, promptBytes: 39, usage: { inputTokens: 23, outputTokens: 1 } };
  assert.equal(workResultSchema.safeParse({ ...result, workMetrics: metrics }).success, false);
  f.runtime.markEvent(first.event.id, 'done');
  const settled = f.store.finish(first.event.id, result, 'completed', undefined, output, undefined, metrics)!;
  const reopened = new WorkspaceStore(f.runtime);
  assert.deepEqual(reopened.run(first.event.id)!.metrics, metrics);
  const repeated = reopened.finish(first.event.id, result, 'completed', undefined, output, undefined, { kind: 'runner' })!;
  assert.deepEqual(repeated.usage, settled.usage);
  assert.deepEqual(reopened.result(work.id, first.event.id).run.metrics, metrics);
  assert.equal(repeated.delivery?.runId, undefined, 'usage cannot satisfy a delivery condition');
  assert.equal(f.deliver().status, 'completed');
  assert.equal(reopened.runs(work.id).filter(item => item.metrics).length, 1);
});

test('adaptive routing respects pins, session identity, active load and same-stage verified history only', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(workCreateSchema.parse({ ...f.input, preferences: { routing: 'adaptive', allowedHarnesses: ['codex', 'pi'] } }), 'operator');
  const task = work.tasks[0]!, available = ['codex', 'pi', 'claude'] as const;
  const run = (engine: 'codex' | 'pi', verified: boolean) => ({ eventId: randomUUID(), revision: 1, workId: work.id, taskId: task.id,
    status: 'finished', route: { kind: 'implementation', harness: engine, reason: 'available' }, verified } as WorkRun);
  const choose = (runs: WorkRun[]) => chooseWorkspaceRoute(work, task, [...available], 'codex', runs);
  assert.equal(choose([]).reason, 'default');
  assert.equal(choose([{ ...run('codex', false), status: 'running' }]).harness, 'pi');
  assert.equal(choose([run('pi', true)]).harness, 'codex');
  const history = [run('pi', true), run('pi', true), run('codex', false), run('codex', true)];
  assert.equal(choose(history).reason, 'history'); assert.equal(choose(history).harness, 'pi');
  assert.equal(choose(history.map(item => ({ ...item, workId: randomUUID() }))).harness, 'codex');
  assert.equal(choose(history.map(item => ({ ...item, status: 'superseded' }))).harness, 'codex');
  assert.equal(choose(history.map(item => ({ ...item, route: { ...item.route!, kind: 'delivery' } }))).harness, 'codex');
  task.route = choose([]); assert.equal(choose(history).reason, 'resume'); assert.equal(choose(history).harness, 'codex');
  assert.throws(() => chooseWorkspaceRoute(work, task, ['pi'], 'pi', history), { code: 'work_engine_unavailable' });
  assert.throws(() => chooseWorkspaceRoute(work, task, [...available], 'pi', history, 'pi'), { code: 'approval_binding' });
  const delivery = { ...task, id: '__delivery', kind: 'delivery' as const, route: undefined };
  assert.equal(chooseWorkspaceRoute(work, delivery, [...available], 'codex', history).reason, 'independent');
  assert.equal(chooseWorkspaceRoute(work, { ...delivery, kind: 'integration', integrationFor: task.id }, [...available], 'pi', history).reason, 'author');
  assert.throws(() => chooseWorkspaceRoute(work, { ...delivery, harness: 'claude' }, [...available], 'codex', []), { code: 'work_engine_unavailable' });
  work.preferences.preferredHarness = 'codex'; work.preferences.model = 'preferred-model';
  assert.equal(chooseWorkspaceRoute(work, delivery, [...available], 'pi', history).harness, 'codex');
  assert.equal(chooseWorkspaceRoute(work, { ...delivery, harness: 'pi' }, [...available], 'codex', history).model, undefined);
  assert.throws(() => workCreateSchema.parse({ ...f.input, preferences: { routing: 'adaptive', model: 'unbound' } }), /Pin an engine/);
});

test('a required review stays live on a targeted change, while a question about a reused module cannot requeue it', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [
    modulePlan('input', ['source']), modulePlan('misc', ['other']),
    { ...modulePlan('report', ['report.txt'], ['report'], ['input']), reviewHarness: 'pi' },
  ] });
  const id = f.store.create(input, 'operator').work.id;
  for (let index = 0; index < 4; index++) {
    const job = f.claim();
    f.finish(job.event.id, report(job.work, job.task.id, job.task.conditionIds, job.task.reviewFor ? { review: { verdict: 'pass' } } : {}));
  }
  assert.equal(f.deliver().status, 'completed');
  const delta = f.store.revise(id, { expectedRevision: 1, requestKey: 'minor', request: 'Change other', affectedTaskIds: ['misc'] }, 'operator').work;
  assert.deepEqual(delta.incremental?.reusedTaskIds, ['input']);
  assert.ok(delta.tasks.some(item => item.reviewFor === 'report'));
  const job = f.claim();
  const pending = f.finish(job.event.id, report(job.work, job.task.id, [], {
    status: 'blocked', evidence: [], artifacts: [], questions: [{ key: 'format', question: 'What is the source format?', taskIds: ['input'] }],
  }));
  assert.equal(pending.tasks.find(item => item.id === job.task.id)?.status, 'blocked');
  const next = f.store.answer(id, pending.decisions[0]!.id, { expectedRevision: 2, requestKey: 'format', answer: 'Keep the source' }, 'operator').work;
  assert.equal(next.tasks.find(item => item.id === 'input')?.status, 'reused');
  assert.ok(!f.store.runs(id).some(item => item.taskId === 'input' && item.revision === 2));
});

test('goal-only work starts with one planner; replay and restart preserve the graph, overlap edges and pinned review', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ scopeKey: f.input.scopeKey, goal: 'Deliver an export', requestKey: 'goal', planning: { reviewHarness: 'pi' } });
  const { work } = f.store.create(input, 'operator');
  assert.equal(work.title, input.goal); assert.equal(work.plan, input.goal);
  assert.deepEqual(work.acceptanceConditions.map(item => [item.id, item.verification, item.artifactPath]), [['goal', 'artifact', undefined]]);
  const first = f.claim();
  assert.equal(first.task.kind, 'planning'); assert.equal(f.store.runs(work.id).length, 1);
  const prompt = workspaceExecutionPrompt(first.work, first.task);
  assert.match(prompt, /read-only planner/); assert.match(prompt, /one final implementation/);
  const result = planResult(first.work, [
    modulePlan('combine', ['export.txt'], ['goal'], ['api', 'web']),
    modulePlan('api', ['Src/shared'], [], ['types']),
    modulePlan('types', ['types.ts']),
    modulePlan('web', ['src/SHARED/example.ts']),
    modulePlan('extra', ['src/shared-other']),
  ]);
  result.modules![0]!.dependsOn.push('extra');
  const original = f.output(first.event.id);
  const installed = f.finish(first.event.id, result);
  assert.equal(installed.tasks.length, 6);
  assert.deepEqual(installed.tasks.filter(item => item.status === 'queued').map(item => item.id), ['types', 'extra']);
  assert.deepEqual(installed.tasks.find(item => item.id === 'web')!.serializedAfter, ['api']);
  assert.deepEqual(workspaceDependencies(installed, installed.tasks.find(item => item.id === 'web')!), ['api']);
  assert.equal(installed.tasks.find(item => item.reviewFor === 'combine')?.harness, 'pi');
  assert.equal(installed.outputs?.__plan, undefined);
  assert.equal(installed.planning?.runId, first.event.id);
  assert.equal(installed.usage.runs, 1);
  const reopened = new WorkspaceStore(f.runtime); reopened.recover();
  assert.equal(reopened.create(input, 'operator').inserted, false);
  assert.deepEqual(reopened.finish(first.event.id, result, 'completed', undefined, original)!.tasks, installed.tasks);
  assert.equal(reopened.runs(work.id).length, 3);
  assert.deepEqual(reopened.require(work.id).acceptanceConditions, work.acceptanceConditions);
  const revised = reopened.revise(work.id, { expectedRevision: 1, requestKey: 'next', request: 'Change the export name' }, 'operator').work;
  assert.deepEqual(revised.tasks.map(item => item.id), ['__plan']); assert.equal(revised.planning?.reviewHarness, 'pi');
  assert.equal(revised.planning?.summary, undefined); assert.equal(revised.usage.runs, 1);
  assert.equal(reopened.runs(work.id).filter(run => run.status === 'queued').length, 1);
});

test('invalid planning graphs stall atomically without dispatching partial work or weakening the handoff', t => {
  const one = modulePlan('a', ['a.ts'], ['report']), two = modulePlan('b', ['b.ts']);
  for (const [modules, preferences, planning] of [
    [[one, one], {}, {}], [[{ ...one, dependsOn: ['missing'] }], {}, {}],
    [[{ ...one, dependsOn: ['b'] }, { ...two, dependsOn: ['a'] }], {}, {}],
    [[two], {}, {}], [[one, { ...two, conditionIds: ['report'] }], {}, {}],
    [[one, { ...two, conditionIds: ['other'] }], {}, {}],
    [[one, two], { maxRuns: 3 }, {}], [[one, two], {}, { reviewHarness: 'pi' }],
  ] as const) {
    const f = setup(); t.after(() => f.db.close());
    const input = workCreateSchema.parse({ ...f.input, tasks: undefined, preferences, planning });
    const work = f.store.create(input, 'operator').work;
    const first = f.claim(), bad = f.finish(first.event.id, planResult(first.work, [...modules]));
    assert.equal(bad.status, 'stalled');
    assert.deepEqual(bad.tasks.map(item => item.id), ['__plan']);
    assert.equal(bad.planning?.summary, undefined); assert.equal(f.runtime.pendingScopes().length, 0);
    assert.equal(f.store.runs(work.id).length, 1); assert.equal(bad.published, undefined);
  }
});

test('planning cannot grant capabilities, choose a new engine, write private paths or claim completed evidence', t => {
  const f = setup(); t.after(() => f.db.close());
  const initial = { ...f.input, tasks: undefined, planning: {} };
  assert.throws(() => workCreateSchema.parse({ ...f.input, planning: {} }));
  assert.throws(() => workCreateSchema.parse({ ...initial, planning: undefined }));
  for (const overrides of [{ preferences: { maxRuns: 2 } }, { preferences: { allowedHarnesses: ['pi'] }, planning: { reviewHarness: 'codex' } }]) {
    assert.throws(() => f.store.create(workCreateSchema.parse({ ...initial, ...overrides }), 'operator'), { code: 'invalid_plan' });
  }
  const work = f.store.create(workCreateSchema.parse(initial), 'operator').work, first = f.claim();
  const module = modulePlan('a', ['src/api.ts'], ['report']);
  for (const extra of [{ harness: 'pi' }, { automation: { allowFileWrites: true } }, { reviewHarness: 'pi' }, { kind: 'delivery' },
    { id: '__plan' }, { id: 'peer_a' }, { command: { executable: 'echo' } }, { status: 'verified' }]) {
    assert.throws(() => planResult(work, [{ ...module, ...extra }]));
  }
  for (const path of ['.', 'glob/*', '../elsewhere', 'private\\name', '.git/index', '.homeagent/secret', '.env', 'dir/NUL', 'a//b', '/abs', 'a/.']) {
    assert.throws(() => planResult(work, [{ ...module, writePaths: [path] }]), path);
  }
  const unrelated = { ...planResult(work, [module]), ...report(work, '__plan', []) };
  assert.equal(f.finish(first.event.id, unrelated).status, 'stalled');
  assert.equal(f.store.require(work.id).artifacts.length, 0);
  f.store.resume(work.id, { expectedRevision: 1, requestKey: 'fix', evidence: 'Submit only the new module allocation', taskIds: ['__plan'] }, 'operator');
  const retry = f.claim();
  const tampered = f.output(retry.event.id); tampered.treeOid = sha('changed').slice(0, 40); tampered.manifest.treeOid = tampered.treeOid;
  f.runtime.markEvent(retry.event.id, 'done');
  const stopped = f.store.finish(retry.event.id, planResult(work, [module]), 'completed', undefined, tampered)!;
  assert.equal(stopped.status, 'stalled'); assert.equal(stopped.tasks.length, 1);
  assert.equal(f.store.runs(work.id).length, 2);
});

test('a planning question can resume; a late allocation cannot replace an explicit revised plan', t => {
  const f = setup(); t.after(() => f.db.close());
  const work = f.store.create(workCreateSchema.parse({ ...f.input, tasks: undefined, planning: {} }), 'operator').work;
  const first = f.claim(), question = workResultSchema.parse({ workId: work.id, revision: 1, taskId: '__plan', status: 'blocked', summary: 'Need format',
    questions: [{ key: 'format', question: 'Which format?', taskIds: ['__plan'] }], artifacts: [], evidence: [] });
  const waiting = f.finish(first.event.id, question); assert.equal(waiting.status, 'blocked');
  f.store.answer(work.id, waiting.decisions[0]!.id, { expectedRevision: 1, requestKey: 'answer', answer: 'Plain text only' }, 'operator');
  const resumed = f.claim(); assert.match(workspaceExecutionPrompt(resumed.work, resumed.task), /Plain text only/);
  const input = { requestKey: 'manual', expectedRevision: 1, request: 'Use my exact tasks', tasks: f.input.tasks };
  assert.throws(() => f.store.revise(work.id, { ...input, planning: {} }, 'operator'), /Cannot submit planning and tasks/);
  const manual = f.store.revise(work.id, input, 'operator').work;
  assert.equal(manual.planning, undefined);
  const current = f.finish(resumed.event.id, planResult(work, [modulePlan('old', ['old.txt'], ['report'])]));
  assert.deepEqual(current.tasks.map(item => item.id), ['report']); assert.equal(current.revision, 2);
  assert.equal(plannedWrites(current, current.tasks[0]!), undefined);
});

test('one work retains revisions/artifacts, atomic replay receipts, and stale results cannot complete newer requirements', t => {
  const f = setup(); t.after(() => f.db.close());
  const created = f.store.create(f.input, 'mcp:grok'), first = f.claim();
  assert.equal(f.store.create(f.input, 'mcp:grok').inserted, false);
  assert.equal(f.runtime.listEvents().length, 1);
  assert.throws(() => f.store.create({ ...f.input, goal: 'Different goal' }, 'mcp:grok'), /Request key/);
  const revision = { expectedRevision: 1, requestKey: 'muse-revision', request: 'Make a second version' };
  assert.equal(f.store.revise(created.work.id, revision, 'mcp:muse').work.id, created.work.id);
  const obsolete = f.finish(first.event.id, report(first.work));
  assert.notEqual(obsolete.status, 'completed'); assert.equal(obsolete.revision, 2);
  assert.equal(f.store.runs(obsolete.id).find(run => run.eventId === first.event.id)!.status, 'superseded');
  assert.equal(f.store.result(obsolete.id, first.event.id).result.revision, 1);
  const second = f.claim(), result = report(second.work), module = f.finish(second.event.id, result);
  assert.notEqual(module.status, 'completed'); assert.equal(module.artifacts.length, 1);
  assert.equal(f.store.finish(second.event.id, result, 'completed', undefined, f.output(second.event.id))!.artifacts.length, 1);
  assert.throws(() => f.store.finish(second.event.id, { ...result, summary: 'Changed replay' }, 'completed', undefined, f.output(second.event.id)), /different result/);
  assert.throws(() => f.store.acknowledge(module.id, 2, 'operator'), /published delivery/);
  const completed = f.deliver(); assert.equal(completed.status, 'completed');
  assert.equal(f.store.revise(created.work.id, revision, 'mcp:muse').inserted, false);
  assert.throws(() => f.store.revise(created.work.id, { ...revision, requestKey: 'stale' }, 'mcp:muse'), /Requirements changed/);
  const oldId = completed.artifacts[0]!.id;
  f.store.revise(completed.id, { expectedRevision: 2, requestKey: 'third', request: 'Refine the title' }, 'operator');
  assert.equal(f.store.artifact(completed.id, oldId).artifact.revision, 2);
  assert.throws(() => f.store.artifact(randomUUID(), oldId), /not found/);
});

test('a missing critical decision blocks only its modules and the saved answer wakes exactly those modules', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, acceptanceConditions: [{ id: 'one', text: 'First output', verification: 'artifact', artifactPath: 'report.txt' }, { id: 'two', text: 'Independent output', verification: 'artifact', artifactPath: 'report.txt' }], tasks: [
    { id: 'one', title: 'Need decision', instructions: 'Ask missing choice', conditionIds: ['one'] },
    { id: 'two', title: 'Independent', instructions: 'Continue unrelated work', conditionIds: ['two'] },
  ] });
  const created = f.store.create(input, 'mcp:grok'), first = f.claim();
  const blocked = f.finish(first.event.id, workResultSchema.parse({ workId: created.work.id, revision: 1, taskId: 'one', status: 'blocked', summary: 'Missing classification choice', artifacts: [], evidence: [], questions: [{ key: 'include_similar', question: 'Include recolored photos?', options: ['include', 'exclude'], taskIds: ['one'] }] }));
  assert.equal(blocked.tasks[0]!.status, 'blocked'); assert.equal(blocked.tasks[1]!.status, 'queued');
  const independent = f.claim(); assert.equal(independent.task.id, 'two');
  const waiting = f.finish(independent.event.id, report(independent.work, 'two', ['two'])); assert.equal(waiting.status, 'blocked');
  assert.equal(f.runtime.listEvents().filter(event => event.status === 'pending').length, 0);
  const decision = waiting.decisions.find(item => !item.answer)!;
  const answer = { expectedRevision: 1, requestKey: 'answer-choice', answer: 'Exclude recolored photos' };
  const resumed = f.store.answer(waiting.id, decision.id, answer, 'operator'); assert.equal(resumed.work.tasks[0]!.status, 'queued');
  assert.equal(f.store.answer(waiting.id, decision.id, answer, 'operator').inserted, false);
  const last = f.claim(); assert.equal(last.task.id, 'one');
  assert.notEqual(f.finish(last.event.id, report(last.work, 'one', ['one'])).status, 'completed');
  assert.equal(f.deliver().status, 'completed');
});

test('command conditions cannot be certified by file existence, arbitrary condition IDs, or a different required command', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, acceptanceConditions: [{ id: 'report', text: 'Required check passes', command: { executable: 'node', args: ['required-check.mjs'] } }] });
  f.store.create(input, 'operator'); const first = f.claim();
  assert.equal(f.finish(first.event.id, report(first.work)).status, 'stalled');
  assert.equal(f.runtime.pendingScopes().length, 0);
  f.store.resume(first.work.id, { expectedRevision: 1, requestKey: 'new-check', taskIds: ['report'], evidence: 'Use the required verification command' }, 'operator');
  const second = f.claim(), wrong = report(second.work, 'report', [], { evidence: [{ id: 'command', conditionIds: ['report'], summary: 'Another check', kind: 'command', sha256: sha('ok'), passed: true, command: { executable: 'node', args: ['different.mjs'], exitCode: 0, output: 'ok' } }] });
  assert.equal(f.finish(second.event.id, wrong).status, 'stalled');
  assert.throws(() => f.store.resume(first.work.id, { expectedRevision: 1, requestKey: 'repeat-evidence', taskIds: ['report'], evidence: 'Use the required verification command' }, 'operator'), /already failed/);
  f.store.resume(first.work.id, { expectedRevision: 1, requestKey: 'fixed-check', taskIds: ['report'], evidence: 'Fixed the required-check file; execute it now' }, 'operator');
  const third = f.claim(), correct = report(third.work, 'report', [], { evidence: [{ id: 'command', conditionIds: ['report'], summary: 'Required check observed', kind: 'command', sha256: sha('passed'), passed: true, command: { executable: 'node', args: ['required-check.mjs'], exitCode: 0, output: 'passed' } }] });
  assert.notEqual(f.finish(third.event.id, correct).status, 'completed');
  assert.equal(f.deliver(correct).status, 'completed');
});

test('a successful unrelated command cannot automatically accept free-text conditions; only the operator can publish the exact candidate', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxRuns: 2 },
    acceptanceConditions: [{ id: 'report', text: 'CSV totals are correct' }, { id: 'button', text: 'The page has a download button' }],
    tasks: [{ ...f.input.tasks[0]!, conditionIds: ['report', 'button'] }] });
  const id = f.store.create(input, 'mcp:cloud').work.id, first = f.claim();
  const check = report(first.work, first.task.id, [], { evidence: [{ id: 'format', conditionIds: ['report', 'button'], summary: 'Formatting', kind: 'command', passed: true,
    sha256: sha('ok'), command: { executable: 'check-format', args: [], exitCode: 0, output: 'ok' } }] });
  f.finish(first.event.id, check);
  const pending = f.deliver(check), decision = pending.decisions.find(item => item.acceptance)!;
  assert.equal(pending.status, 'blocked'); assert.equal(pending.usage.runs, 2);
  assert.equal(pending.published, undefined); assert.ok(pending.artifacts.every(item => !item.published));
  assert.deepEqual(decision.acceptance!.conditionIds, ['report', 'button']);
  assert.throws(() => f.store.acknowledge(id, 1, 'operator'), /published/);
  const yes = { expectedRevision: 1, requestKey: 'confirm', answer: '确认通过' };
  assert.throws(() => f.store.answer(id, decision.id, yes, 'mcp:cloud'), { code: 'operator_required' });
  assert.throws(() => f.store.answer(id, decision.id, { ...yes, answer: 'ok' }, 'operator'), { code: 'acceptance_choice' });
  const reopened = new WorkspaceStore(f.runtime), accepted = reopened.answer(id, decision.id, yes, 'operator').work;
  assert.equal(accepted.status, 'completed'); assert.equal(accepted.usage.runs, 2);
  assert.equal(accepted.delivery?.runId, decision.acceptance!.runId);
  assert.equal(accepted.published!.treeOid, decision.acceptance!.treeOid);
  assert.deepEqual(accepted.artifacts.filter(item => item.published).map(item => item.id), decision.acceptance!.artifacts.map(item => item.id));
  assert.equal(reopened.answer(id, decision.id, yes, 'operator').inserted, false);
  assert.equal(reopened.runs(id).length, 2);
});

test('rejecting an unbound artifact candidate never publishes or replays it; revised work cannot accept older candidates', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, acceptanceConditions: [{ id: 'report', text: 'Looks correct', verification: 'artifact' }] });
  const id = f.store.create(input, 'operator').work.id, first = f.claim();
  f.finish(first.event.id, report(first.work));
  const candidate = f.deliver().decisions.find(item => item.acceptance)!;
  const declined = f.store.answer(id, candidate.id, { expectedRevision: 1, requestKey: 'decline', answer: '退回修改' }, 'operator').work;
  assert.equal(declined.status, 'stalled'); assert.equal(declined.published, undefined);
  assert.equal(f.runtime.pendingScopes().length, 0);
  f.store.resume(id, { expectedRevision: 1, requestKey: 'retry', evidence: 'Check the revised document', taskIds: ['__delivery'] }, 'operator');
  const next = f.deliver().decisions.find(item => item.acceptance && !item.answer)!;
  assert.notEqual(next.acceptance!.runId, candidate.acceptance!.runId);
  f.store.revise(id, { expectedRevision: 1, requestKey: 'revision', request: 'Use the new version' }, 'operator');
  assert.throws(() => f.store.answer(id, next.id, { expectedRevision: 2, requestKey: 'too-late', answer: '确认通过' }, 'operator'), { code: 'decision_not_found' });
  assert.equal(f.store.require(id).published, undefined);
});

test('exhausted budgets and interrupted effects retain reasons while independent modules continue without polling models', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxRuns: 1 }, tasks: [...f.input.tasks, { id: 'independent', title: 'Independent', instructions: 'Inspect' }] });
  const created = f.store.create(input, 'operator'), first = f.claim();
  const stopped = f.finish(first.event.id, report(first.work)); assert.equal(stopped.status, 'budget_exhausted');
  assert.equal(stopped.usage.runs, 1); assert.equal(f.runtime.pendingScopes().length, 0);
  assert.ok(stopped.history.some(item => item.kind === 'budget_exhausted'));
  const revised = f.store.revise(created.work.id, { expectedRevision: 1, requestKey: 'more-budget', request: 'Continue in the approved budget', preferences: { ...input.preferences, maxRuns: 4 } }, 'operator');
  const active = f.claim(); f.runtime.recoverInterrupted(); f.store.recover();
  const recovered = f.store.require(revised.work.id);
  assert.equal(recovered.tasks.find(task => task.id === active.task.id)!.status, 'stalled');
  assert.match(recovered.tasks.find(task => task.id === active.task.id)!.resumeCondition!, /Inspect/);
  assert.equal(recovered.tasks.find(task => task.id === active.task.id)!.diagnosis?.requiresInspection, true);
  assert.equal(f.store.run(active.event.id)!.diagnosis?.code, 'interrupted');
  assert.equal(recovered.tasks.find(task => task.id === 'independent')!.status, 'queued');
  f.store.recover(); assert.equal(f.runtime.listEvents().filter(event => event.status === 'pending').length, 1);
});

test('uncertain recovery binds every selected attempt, rejects stale confirmation and does not replay after restart', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(f.input, 'operator'), first = f.claim();
  const stopped = f.finish(first.event.id, undefined, 'cancelled', 'Lost connection');
  assert.equal(stopped.tasks[0]!.diagnosis?.code, 'interrupted');
  const base = { expectedRevision: 1, requestKey: 'resume', evidence: 'Inspected the checkout. Only verify.', taskIds: ['report'] };
  assert.throws(() => f.store.resume(work.id, base, 'operator'), { code: 'inspection_required' });
  assert.throws(() => f.store.resume(work.id, { ...base, inspected: true }, 'operator'), { code: 'inspection_required' });
  assert.throws(() => f.store.resume(work.id, { ...base, expectedAttempts: { report: 1 } }, 'operator'), { code: 'inspection_required' });
  assert.equal(f.runtime.pendingScopes().length, 0);
  const inspected = { ...base, expectedAttempts: { report: 1 }, inspected: true as const };
  assert.equal(f.store.resume(work.id, inspected, 'operator').inserted, true);
  const next = f.claim();
  assert.equal(next.task.ownerSessionId, first.task.ownerSessionId);
  assert.match(workspaceExecutionPrompt(next.work, next.task), /Never repeat an uncertain operation/);
  f.finish(next.event.id, undefined, 'cancelled', 'Lost connection');
  const reopened = new WorkspaceStore(f.runtime); reopened.recover();
  assert.equal(reopened.resume(work.id, inspected, 'operator').inserted, false);
  assert.throws(() => reopened.resume(work.id, { ...inspected, requestKey: 'stale', evidence: 'Inspect again' }, 'operator'), { code: 'resume_conflict' });
  assert.throws(() => reopened.resume(work.id, { ...inspected, expectedAttempts: { report: 2 }, requestKey: 'same',
    evidence: 'Inspected  the checkout.\r\nOnly verify.' }, 'operator'), { code: 'no_new_evidence' });
  assert.equal(f.runtime.pendingScopes().length, 0);
  const after = reopened.require(work.id);
  assert.equal(after.history.filter(item => item.kind === 'effects_inspected').length, 1);
  assert.equal(after.usage.runs, 2);
});

test('mixed recovery requests roll back atomically when one uncertain module has not been inspected', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [...f.input.tasks!, { id: 'second', title: 'Second', instructions: 'Other scope' }] });
  const { work } = f.store.create(input, 'operator');
  const first = f.claim();
  f.finish(first.event.id, report(first.work, 'report', [], { status: 'failed', summary: '429 network timeout', evidence: [], artifacts: [] }));
  const next = f.claim(); f.finish(next.event.id, undefined, 'cancelled');
  const action = { expectedRevision: 1, requestKey: 'both', evidence: 'Inspected outputs', taskIds: ['report', 'second'], expectedAttempts: { report: 1, second: 1 } };
  assert.throws(() => f.store.resume(work.id, action, 'operator'), { code: 'inspection_required' });
  const unchanged = f.store.require(work.id);
  assert.deepEqual(unchanged.tasks.map(task => task.status), ['stalled', 'stalled']);
  assert.deepEqual(unchanged.tasks.map(task => task.diagnosis?.code), ['task_failed', 'interrupted']);
  assert.equal(unchanged.history.filter(item => item.kind.startsWith('resume:')).length, 0);
  assert.equal(f.runtime.pendingScopes().length, 0);
  const accepted = f.store.resume(work.id, { ...action, inspected: true }, 'operator');
  assert.deepEqual(accepted.work.tasks.map(task => task.status), ['queued', 'queued']);
  assert.equal(accepted.work.history.filter(item => item.kind === 'effects_inspected').length, 1);
});

test('failed command evidence identifies its check and exit code without promoting command text to a provider diagnosis', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, acceptanceConditions: [{ id: 'report', text: 'Test', command: { executable: 'verify', args: [] } }] });
  f.store.create(input, 'operator');
  const job = f.claim(), output = '401 quota authentication private fixture';
  const failed = report(job.work, 'report', [], { evidence: [{
    id: 'build', conditionIds: ['report'], summary: 'Build test', kind: 'command', passed: false, sha256: sha(output),
    command: { executable: 'verify', args: [], output, exitCode: 7 },
  }] });
  assert.equal(workResultSchema.safeParse({ ...failed, workFailure: 'authentication' }).success, false);
  const stopped = f.finish(job.event.id, failed), target = stopped.tasks[0]!;
  assert.equal(stopped.status, 'stalled'); assert.equal(target.diagnosis?.code, 'check_failed');
  assert.equal(target.diagnosis?.requiresInspection, false);
  assert.match(target.lastFailure!, /build.*7/);
  assert.doesNotMatch(target.lastFailure!, /private fixture/);
  assert.equal(stopped.evidence[0]!.command?.output, output);
  assert.deepEqual(f.store.run(job.event.id)?.diagnosis, target.diagnosis);
});

test('a missing exit code cannot be treated as an ordinary failed check or masked by another pass', t => {
  const f = setup(); t.after(() => f.db.close());
  f.store.create(f.input, 'operator');
  const job = f.claim(), result = report(job.work);
  result.evidence.push({ id: 'lost', summary: 'No exit code', conditionIds: [], kind: 'command', passed: false, sha256: sha(''),
    command: { executable: 'verify', args: [], output: '', exitCode: null } });
  const stopped = f.finish(job.event.id, result);
  assert.equal(stopped.status, 'stalled');
  assert.equal(stopped.tasks[0]!.diagnosis?.code, 'uncertain');
  assert.equal(stopped.tasks[0]!.diagnosis?.requiresInspection, true);
  assert.equal(stopped.delivery, undefined); assert.equal(f.runtime.pendingScopes().length, 0);
});

test('blocking peer findings are handed to one corrective writer before downstream admission, with original revision edges preserved', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [
    { ...f.input.tasks[0]!, harness: 'codex' },
    { id: 'web', title: 'Use report', instructions: 'Read the reviewed output', dependsOn: ['report'] },
    { id: 'independent', title: 'Independent', instructions: 'Unrelated work' },
  ] });
  f.store.create(input, 'operator'); const first = f.claim();
  f.store.delegatePeer(first.event.id, 'claude', 'Check report escaping and output format');
  f.store.delegatePeer(first.event.id, 'claude', 'Check report escaping and output format');
  f.store.delegatePeer(first.event.id, 'pi', 'Check report totals');
  assert.equal(f.store.require(first.work.id).tasks.length, 5);
  const initial = f.finish(first.event.id, report(first.work));
  assert.equal(initial.tasks.find(item => item.id === 'web')!.status, 'pending');
  const independent = f.claim(); assert.equal(independent.task.id, 'independent');
  f.finish(independent.event.id, report(independent.work, 'independent', [], { summary: 'unrelated summary' }));
  const review = f.claim(); assert.equal(review.task.kind, 'review'); assert.equal(review.task.harness, 'claude');
  const reviewed = f.finish(review.event.id, report(review.work, review.task.id, [], {
    summary: 'Missing CSV column in the report', review: { verdict: 'changes_requested', findings: ['report.txt: add the total column'] },
  }));
  assert.equal(reviewed.tasks.some(item => item.integrationFor), false);
  const second = f.claim(); assert.equal(second.task.harness, 'pi');
  const waiting = f.finish(second.event.id, report(second.work, second.task.id, [], { review: { verdict: 'pass' } }));
  assert.equal(waiting.tasks.find(item => item.id === 'web')!.status, 'pending');
  assert.equal(waiting.tasks.filter(task => task.integrationFor).length, 1);
  const integration = f.claim(); assert.equal(integration.task.kind, 'integration');
  assert.equal(integration.task.harness, 'codex'); assert.deepEqual(integration.task.conditionIds, ['report']);
  const prompt = workspaceExecutionPrompt(integration.work, integration.task);
  assert.match(prompt, /Missing CSV column/); assert.match(prompt, /add the total column/); assert.doesNotMatch(prompt, /unrelated summary/);
  assert.notEqual(f.finish(integration.event.id, report(integration.work, integration.task.id, ['report'], { summary: 'Total column restored' })).status, 'completed');
  const web = f.claim(); assert.equal(web.task.id, 'web');
  assert.deepEqual(workspaceDependencies(web.work, web.task), [integration.task.id]);
  assert.match(workspaceExecutionPrompt(web.work, web.task), /Total column restored/);
  const combined = f.finish(web.event.id, report(web.work, 'web', []));
  assert.deepEqual(combined.delivery?.sourceTaskIds, ['web', 'independent']);
  assert.equal(f.deliver().status, 'completed');
  assert.ok(f.store.runs(first.work.id).every(run => run.workId === first.work.id));
  const revised = f.store.revise(first.work.id, { expectedRevision: 1, requestKey: 'again', request: 'Next revision' }, 'operator').work;
  assert.deepEqual(revised.tasks.find(task => task.id === 'web')!.dependsOn, ['report']);
  assert.ok(revised.tasks.every(task => !task.handoff && !task.reviewFor && !task.integrationFor));
});

test('passing peer needs no corrective turn, cannot exceed the work budget and survives cold state reload', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxRuns: 3, allowedHarnesses: ['codex', 'claude'] } });
  const id = f.store.create(input, 'operator').work.id, initial = f.claim();
  assert.throws(() => f.store.delegatePeer(initial.event.id, 'pi', 'check'), { code: 'peer_forbidden' });
  f.store.delegatePeer(initial.event.id, 'claude', 'check');
  assert.throws(() => f.store.delegatePeer(initial.event.id, 'claude', 'another check'), { code: 'peer_budget' });
  f.finish(initial.event.id, report(initial.work));
  const peer = f.claim();
  f.finish(peer.event.id, report(peer.work, peer.task.id, [], { review: { verdict: 'pass' }, summary: 'Escaping verified' }));
  const restored = new WorkspaceStore(f.runtime).require(id);
  assert.deepEqual(restored.delivery?.sourceTaskIds, [peer.task.id]);
  assert.equal(restored.tasks.filter(task => task.kind === 'integration').length, 0);
  assert.match(workspaceExecutionPrompt(restored, restored.tasks.at(-1)!), /Escaping verified/);
  assert.equal(f.deliver().status, 'completed');
});

test('pinned reviews retain the authorized reviewer across revisions and reject an unchanged correction', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [{ ...f.input.tasks[0]!, reviewHarness: 'pi' }] });
  for (const preferences of [{ allowedHarnesses: ['claude'] }, { maxRuns: 2 }]) {
    assert.throws(() => f.store.create(workCreateSchema.parse({ ...input, preferences }), 'operator'), { code: 'invalid_plan' });
  }
  const id = f.store.create(input, 'operator').work.id, first = f.claim();
  f.finish(first.event.id, report(first.work));
  const peer = f.claim(); assert.equal(peer.task.harness, 'pi');
  f.finish(peer.event.id, report(peer.work, peer.task.id, [], { review: { verdict: 'changes_requested', findings: ['Fix the totals'] } }));
  const correct = f.claim(), output = f.output(correct.event.id);
  output.treeOid = correct.work.outputs!.report!.treeOid; output.manifest.treeOid = output.treeOid;
  const stalled = f.runtime.transaction(() => {
    f.runtime.markEvent(correct.event.id, 'done');
    return f.store.finish(correct.event.id, report(correct.work, correct.task.id), 'completed', undefined, output)!;
  });
  assert.equal(stalled.status, 'stalled'); assert.equal(stalled.delivery, undefined);
  const revised = f.store.revise(id, { expectedRevision: 1, requestKey: 'edit', request: 'Retry with the corrected source' }, 'operator').work;
  assert.equal(revised.tasks.length, 2);
  assert.equal(revised.tasks.find(task => task.reviewFor === 'report')!.harness, 'pi');
  assert.equal(revised.tasks.some(task => task.handoff), false);
});

test('missing verdict or changed peer tree stalls without releasing a consumer', t => {
  const f = setup(); t.after(() => f.db.close());
  const id = f.store.create(f.input, 'operator').work.id, initial = f.claim();
  f.store.delegatePeer(initial.event.id, 'claude', 'verify');
  f.finish(initial.event.id, report(initial.work));
  const peer = f.claim();
  assert.equal(f.finish(peer.event.id, report(peer.work, peer.task.id, [])).status, 'stalled');
  assert.throws(() => report(peer.work, peer.task.id, [], { review: { verdict: 'changes_requested', findings: [] } }));
  f.store.resume(id, { expectedRevision: 1, requestKey: 'retry', evidence: 'Return a structured verdict', taskIds: [peer.task.id] }, 'operator');
  const retry = f.claim(), output = f.output(retry.event.id);
  output.treeOid = sha('mutated').slice(0, 40); output.manifest.treeOid = output.treeOid;
  const stopped = f.store.finish(retry.event.id, report(retry.work, peer.task.id, [], { review: { verdict: 'pass' } }), 'completed', undefined, output)!;
  assert.equal(stopped.status, 'stalled'); assert.equal(stopped.delivery, undefined);
  assert.equal(stopped.outputs?.[peer.task.id], undefined);
});

test('completed modules require a trusted base-bound output, and failed outer receipts cannot publish inner success', t => {
  const f = setup(); t.after(() => f.db.close());
  f.store.create(f.input, 'operator'); const first = f.claim(), result = report(first.work);
  assert.throws(() => f.store.finish(first.event.id, result, 'completed'), /trusted Runner tree/);
  const wrong = f.output(first.event.id); wrong.manifest.base = { commitOid: sha('wrong').slice(0, 40), manifestDigest: sha('wrong') };
  assert.throws(() => f.store.finish(first.event.id, result, 'completed', undefined, wrong), /assigned immutable base/);
  assert.equal(f.store.require(first.work.id).artifacts.length, 0);
  const stopped = f.store.finish(first.event.id, result, 'failed', 'outer executor failed', f.output(first.event.id))!;
  assert.equal(stopped.tasks[0]!.status, 'stalled'); assert.equal(stopped.artifacts.length, 0); assert.equal(stopped.evidence.length, 0);
  assert.equal(stopped.delivery, undefined); assert.throws(() => f.store.acknowledge(stopped.id, 1, 'cloud'), /published delivery/);
});

test('direct delivery is explicitly assigned before dispatch; it is not inherited by a later revision', t => {
  const f = setup(); t.after(() => f.db.close());
  const task = { ...f.input.tasks![0]!, writePaths: ['report.txt'] };
  const input = workCreateSchema.parse({ ...f.input, tasks: [task], directDelivery: true, preferences: { maxRuns: 1 } });
  for (const change of [
    { tasks: [{ ...task, reviewHarness: 'pi' }] }, { tasks: [{ ...task, writePaths: ['other.txt'] }] },
    { tasks: [{ ...task, writePaths: undefined }] }, { tasks: [task, { ...task, id: 'other' }] },
    { tasks: undefined, planning: {} }, { preferences: { routing: 'adaptive' } },
    { acceptanceConditions: [{ id: 'report', text: 'Review manually' }] },
    { acceptanceConditions: [...input.acceptanceConditions!, { id: 'extra', text: 'Unbound', verification: 'artifact' }] },
  ]) assert.equal(workCreateSchema.safeParse({ ...input, ...change }).success, false);
  const { work } = f.store.create(input, 'operator');
  assert.deepEqual(work.delivery, { taskId: 'report', sourceTaskIds: [], direct: true });
  const first = f.claim();
  assert.throws(() => f.store.delegatePeer(first.event.id, 'pi', 'try bypass'), { code: 'peer_forbidden' });
  const wrong = f.output(first.event.id);
  wrong.manifest.input = { ...wrong.manifest.input as object, treeOid: '1'.repeat(40) };
  assert.throws(() => f.store.finish(first.event.id, report(first.work), 'completed', undefined, wrong), { code: 'work_output_binding' });
  const delivered = f.finish(first.event.id, report(first.work));
  assert.equal(delivered.status, 'completed');
  assert.equal(delivered.usage.runs, 1);
  assert.equal(delivered.delivery?.runId, first.event.id);
  assert.equal(delivered.artifacts[0]!.published, true);
  const reopened = new WorkspaceStore(f.runtime);
  assert.equal(reopened.create(input, 'operator').inserted, false);
  assert.equal(reopened.runs(work.id).length, 1);
  const revised = reopened.revise(work.id, { expectedRevision: 1, requestKey: 'normal', request: 'Update report', preferences: f.input.preferences }, 'operator').work;
  assert.equal(revised.delivery, undefined);
  const next = f.claim();
  assert.equal(f.finish(next.event.id, report(next.work)).delivery?.taskId, '__delivery');
  assert.equal(f.deliver().status, 'completed');
});

test('a direct run cannot publish a second file or complete with failed evidence', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, directDelivery: true, tasks: [modulePlan('report', ['report.txt'], ['report'])] });
  const { work } = f.store.create(input, 'operator'), first = f.claim(), extra = report(first.work);
  extra.artifacts.push({ ...extra.artifacts[0]!, path: 'unrequested.txt' });
  const stopped = f.finish(first.event.id, extra);
  assert.equal(stopped.status, 'stalled'); assert.equal(stopped.published, undefined);
  assert.ok(stopped.artifacts.every(item => !item.published));
  f.store.resume(work.id, { expectedRevision: 1, requestKey: 'retry', taskIds: ['report'], evidence: 'Only publish the selected file.' }, 'operator');
  const next = f.claim(), failed = report(next.work);
  failed.evidence.push({ id: 'extra', kind: 'command', conditionIds: [], summary: 'Failed optional check', passed: false, sha256: sha('no'), command: { executable: 'check', args: [], exitCode: 1, output: 'no' } });
  assert.equal(f.finish(next.event.id, failed).published, undefined);
});

test('limited slots favor the longest effective chain including serialized writers and peer gates, without reordering ties', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxConcurrentTasks: 1 }, tasks: [
    modulePlan('short', ['one']), modulePlan('shorter', ['two']),
    { ...modulePlan('contract', ['src']), reviewHarness: 'pi' },
    modulePlan('export', ['src/csv.ts']), modulePlan('report', ['report.txt'], ['report'], ['export']),
  ] });
  const { work } = f.store.create(input, 'operator');
  assert.equal(work.tasks[0]!.id, 'short');
  assert.equal(work.tasks.find(task => task.status === 'queued')!.id, 'contract');
  assert.deepEqual(readyWorkspaceTasks(work, 0), []);
  const order: string[] = [];
  for (let index = 0; index < 6; index++) {
    const job = f.claim(); order.push(job.task.reviewFor ? 'review' : job.task.id);
    f.finish(job.event.id, report(job.work, job.task.id, job.task.conditionIds, job.task.reviewFor ? { review: { verdict: 'pass' } } : {}));
  }
  assert.deepEqual(order, ['contract', 'review', 'export', 'short', 'shorter', 'report']);
  assert.equal(f.deliver().status, 'completed');
});

test('a queued module parked by a question releases its slot and wakes once without charging the skipped attempt', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [f.input.tasks![0]!, ...['park', 'other', 'another'].map(id => ({ id, title: id, instructions: id }))] });
  const { work } = f.store.create(input, 'operator'), first = f.claim();
  const prior = first.work.tasks.find(task => task.id === 'park')!;
  assert.equal(prior.status, 'queued');
  const waiting = f.finish(first.event.id, report(first.work, 'report', ['report'], {
    questions: [{ key: 'format', question: 'Which file type?', taskIds: ['park'] }],
  }));
  assert.equal(f.runtime.getEvent(prior.runId!)?.status, 'done');
  assert.equal(f.store.run(prior.runId!)!.outcome, 'blocked_before_start');
  assert.deepEqual(waiting.tasks.filter(item => item.status === 'queued').map(item => item.id), ['other', 'another']);
  assert.equal(waiting.usage.runs, 1);
  const reopened = new WorkspaceStore(f.runtime); reopened.recover();
  const answer = { expectedRevision: 1, requestKey: 'resolve', answer: 'Text only' };
  const decision = waiting.decisions[0]!;
  reopened.answer(work.id, decision.id, answer, 'operator');
  assert.equal(reopened.answer(work.id, decision.id, answer, 'operator').inserted, false);
  for (const id of ['other', 'another', 'park']) {
    const job = f.claim(); assert.equal(job.task.id, id); assert.equal(job.task.attempts, 1);
    if (id === 'park') {
      assert.notEqual(job.event.id, prior.runId);
      assert.equal(job.task.ownerSessionId, prior.ownerSessionId);
      assert.match(workspaceExecutionPrompt(job.work, job.task), /Text only/);
    }
    f.finish(job.event.id, report(job.work, id, []));
  }
  const result = f.deliver();
  assert.equal(result.status, 'completed'); assert.equal(result.usage.runs, 5);
});

test('answering a cross-task decision in flight never queues a second owner or certifies the stale result', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [...f.input.tasks!, { id: 'other', title: 'Other', instructions: 'Other module' }] });
  const id = f.store.create(input, 'operator').work.id;
  const claim = () => f.runtime.claimNextPendingEvent(input.scopeKey, Date.now(), true, (event, active) =>
    f.store.admit(event, active, { parallel: true, maxRunsPerHour: 12, timeoutMs: 30000 }))!;
  const first = claim(); f.pin(first.id); const second = claim();
  const work = f.store.require(id);
  const waiting = f.finish(first.id, report(work, 'report', ['report'], { questions: [{ key: 'shape', question: 'Shape?', taskIds: ['other'] }] }));
  f.store.answer(id, waiting.decisions[0]!.id, { expectedRevision: 1, requestKey: 'shape', answer: 'Square' }, 'operator');
  assert.equal(f.store.runs(id).length, 2);
  const settled = f.finish(second.id, report(work, 'other', []));
  assert.equal(settled.status, 'stalled'); assert.equal(settled.outputs?.other, undefined);
  assert.equal(settled.tasks[0]!.status, 'verified');
  assert.equal(f.runtime.pendingScopes().length, 0);
});

function scheduled(t: test.TestContext) {
  const f = setup(); t.after(() => f.db.close());
  const key = f.input.scopeKey;
  const create = (priority: 'high' | 'normal' | 'background' = 'normal', count = 1, parallel = 1) => {
    const tasks = [...f.input.tasks!, ...Array.from({ length: count - 1 }, (_, n) =>
      ({ id: `extra_${n}`, title: `Extra ${n}`, instructions: 'Independent file' }))];
    return f.store.create(workCreateSchema.parse({ ...f.input, requestKey: randomUUID(), tasks,
      preferences: { maxConcurrentTasks: parallel, maxRuns: 20 } }), 'operator', false, priority).work;
  };
  const claim = (store = f.store, maxRunsPerHour = 12) => f.runtime.claimNextPendingEvent(key, Date.now(), true,
    (event, active) => store.admit(event, active, { parallel: true, maxRunsPerHour, timeoutMs: 30000 }),
    (scope, active) => store.queue.order(scope, active));
  const settle = (id: string) => {
    const run = f.store.run(id)!, work = f.store.require(run.workId);
    const task = work.tasks.find(task => task.id === run.taskId)!;
    return f.finish(id, report(work, task.id, task.conditionIds));
  };
  return { ...f, key, create, claim, settle };
}

test('workspace queue grants a bounded priority lead across reloads without spending waiting runs', t => {
  const f = scheduled(t);
  const background = f.create('background', 3), urgent = f.create('high', 4);
  assert.equal(f.store.queue.snapshot(f.key)(urgent.id).position, 1);
  const picked: string[] = [];
  for (let i = 0; i < 6; i++) {
    const event = f.claim(new WorkspaceStore(f.runtime))!;
    const owner = f.store.run(event.id)!.workId; picked.push(owner);
    if (!i) {
      assert.equal(f.store.require(background.id).usage.runs, 0);
      assert.equal(f.store.queue.snapshot(f.key)(urgent.id).running, true);
    }
    f.pin(event.id); f.settle(event.id);
  }
  assert.deepEqual(picked, [urgent.id, urgent.id, background.id, urgent.id, urgent.id, background.id]);
  assert.equal(f.runtime.runsStarted(f.key), 6);
  assert.equal(f.claim(f.store, 6), undefined);
  assert.equal(f.runtime.runsStarted(f.key), 6);
  const before = f.store.queue.snapshot(f.key)(urgent.id);
  assert.throws(() => f.runtime.transaction(() => { f.claim(); throw new Error('rollback claim'); }), /rollback claim/);
  assert.deepEqual(f.store.queue.snapshot(f.key)(urgent.id), before);
  assert.equal(f.runtime.runsStarted(f.key), 6);
});

test('workspace queue rotates equally ranked works, including their final verification', t => {
  const f = scheduled(t), a = f.create('normal', 2), b = f.create('normal', 2);
  const picked: string[] = [];
  for (let i = 0; i < 6; i++) {
    const event = f.claim()!;
    picked.push(f.store.run(event.id)!.workId);
    f.pin(event.id); f.settle(event.id);
  }
  assert.deepEqual(picked, [a.id, b.id, a.id, b.id, a.id, b.id]);
  for (const work of [a, b]) assert.equal(f.store.require(work.id).status, 'completed');
  assert.equal(f.runtime.pendingScopes().length, 0);
});

test('workspace queue fills a parallel wave, drains it under contention and never interleaves separate works', t => {
  const f = scheduled(t), a = f.create('normal', 4, 2), b = f.create('normal', 2, 2);
  const first = f.claim()!; f.pin(first.id);
  const second = f.claim()!;
  assert.deepEqual([first, second].map(event => f.store.run(event.id)!.workId), [a.id, a.id]);
  assert.equal(f.claim(), undefined);
  f.settle(first.id);
  assert.equal(f.claim(), undefined, 'the open slot cannot extend the batch while another work is waiting');
  assert.equal(f.store.require(b.id).usage.runs, 0);
  f.settle(second.id);
  const next = f.claim()!; assert.equal(f.store.run(next.id)!.workId, b.id);
  assert.equal(f.store.require(a.id).usage.runs, 2);
  assert.equal(f.runtime.runsStarted(f.key), 3);
});

test('workspace queue preserves legacy FIFO barriers, ignores spoofed work fields and spends no turns on priority edits', t => {
  const f = scheduled(t), a = f.create('background');
  const ordinary = f.runtime.enqueueEvent({ scopeKey: f.key, source: 'user', dedupeKey: randomUUID(), payload: { priority: 'high', workId: a.id } }).event;
  const b = f.create('high');
  const edit = { requestKey: randomUUID(), expectedVersion: 1, expectedRevision: 1, priority: 'normal' };
  assert.equal(f.store.reprioritize(b.id, edit).inserted, true);
  assert.equal(f.store.reprioritize(b.id, edit).inserted, false);
  assert.throws(() => f.store.reprioritize(b.id, { ...edit, priority: 'high' }), { code: 'dedupe_conflict' });
  assert.throws(() => f.store.reprioritize(b.id, { ...edit, requestKey: randomUUID() }), { code: 'priority_conflict' });
  assert.throws(() => f.store.reprioritize(b.id, { ...edit, requestKey: randomUUID(), expectedRevision: 2 }), { code: 'revision_conflict' });
  assert.equal(f.store.require(b.id).revision, 1);
  assert.equal(f.store.queue.snapshot(f.key)(b.id).version, 2);
  assert.equal(f.runtime.runsStarted(f.key), 0);
  const first = f.claim()!; assert.equal(f.store.run(first.id)!.workId, a.id); f.pin(first.id); f.settle(first.id);
  assert.equal(f.claim()!.id, ordinary.id);
  assert.equal(f.claim(), undefined, 'an ordinary session is exclusive');
  f.runtime.markEvent(ordinary.id, 'done');
  assert.equal(f.store.run(f.claim()!.id)!.workId, b.id);
});

test('workspace queue ranks before the old 200-event page boundary and never trusts MCP priority', t => {
  const f = scheduled(t);
  assert.throws(() => f.store.create(f.input, 'mcp:test', false, 'high'), { code: 'operator_required' });
  for (let i = 0; i < 201; i++) f.create();
  const last = f.create('high');
  const view = f.store.queue.snapshot(f.key)(last.id);
  assert.equal(view.waiting, 202); assert.equal(view.position, 1);
  assert.equal(f.store.run(f.claim()!.id)?.workId, last.id);
  assert.equal(f.runtime.runsStarted(f.key), 1);
});

test('partial recovery keeps other stalled modules asleep and preserves verified work across replay', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, tasks: [
    ...f.input.tasks!, ...['left', 'right'].map(id => ({ id, title: id, instructions: 'Separate output' })),
  ] });
  const id = f.store.create(input, 'operator').work.id, original = f.claim();
  const saved = f.finish(original.event.id, report(original.work));
  for (const name of ['left', 'right']) {
    const failed = f.claim(); assert.equal(failed.task.id, name);
    f.finish(failed.event.id, report(failed.work, name, [], { status: 'failed', evidence: [], artifacts: [] }));
  }
  const action = { expectedRevision: 1, requestKey: 'one-side', taskIds: ['right'], evidence: 'Use the new right-hand schema' };
  const resumed = f.store.resume(id, action, 'operator').work;
  assert.equal(resumed.tasks.find(item => item.id === 'left')?.status, 'stalled');
  assert.equal(f.store.resume(id, action, 'operator').inserted, false);
  const retry = f.claim(); assert.equal(retry.task.id, 'right');
  const result = f.finish(retry.event.id, report(retry.work, 'right', []));
  assert.equal(result.status, 'stalled');
  assert.deepEqual(result.outputs?.report, saved.outputs?.report);
  assert.deepEqual(result.tasks.map(task => task.attempts), [1, 1, 2]);
  assert.equal(f.runtime.pendingScopes().length, 0);
});

test('workspace queue reserves duration for actual free slots, never charging a saturated device', t => {
  const f = setup(); t.after(() => f.db.close());
  const { work } = f.store.create(workCreateSchema.parse({ ...f.input, preferences: { maxConcurrentTasks: 4, maxWallTimeMs: 12000 },
    tasks: [...f.input.tasks!, { id: 'other', title: 'Other', instructions: 'Independent output' }] }), 'operator');
  const claim = (freeSlots: number) => f.runtime.claimNextPendingEvent(work.scopeKey, Date.now(), true, (event, active) =>
    f.store.admit(event, active, { parallel: true, maxRunsPerHour: 12, timeoutMs: 9000, freeSlots }));
  assert.equal(claim(0), undefined);
  assert.equal(f.store.require(work.id).usage.runs, 0); assert.equal(f.runtime.runsStarted(work.scopeKey), 0);
  const first = claim(1)!;
  assert.equal(f.store.run(first.id)!.reservedWallTimeMs, 9000);
  f.pin(first.id); assert.equal(claim(0), undefined);
  assert.equal(f.store.require(work.id).usage.runs, 1);
});

test('serial tails use the actual available timeout rather than splitting it across idle slots', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxConcurrentTasks: 4, maxWallTimeMs: 12000 }, tasks: [
    f.input.tasks![0]!, { id: 'later', title: 'Later', instructions: 'Wait', dependsOn: ['report'] },
  ] });
  f.store.create(input, 'operator');
  const claim = () => f.runtime.claimNextPendingEvent(input.scopeKey, Date.now(), true, (event, active) =>
    f.store.admit(event, active, { parallel: true, maxRunsPerHour: 12, timeoutMs: 9000 }))!;
  const first = claim(); f.pin(first.id);
  assert.equal(f.store.run(first.id)!.reservedWallTimeMs, 9000);
  const work = f.finish(first.id, report(f.store.require(f.store.run(first.id)!.workId)));
  const next = claim();
  assert.equal(f.store.run(next.id)!.reservedWallTimeMs, Math.min(9000, 12000 - work.usage.wallTimeMs));
});

test('parallel admission reserves one shared budget and cancelled or recovered uncertainty is charged exactly once', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input, preferences: { maxConcurrentTasks: 2, maxWallTimeMs: 8000 }, tasks: [
    ...f.input.tasks, { id: 'B', title: 'B', instructions: 'independent' }, { id: 'C', title: 'C', instructions: 'third root' },
  ] });
  const id = f.store.create(input, 'operator').work.id;
  const claim = () => f.runtime.claimNextPendingEvent('runner:project', Date.now(), true, (event, active) => f.store.admit(event, active, { parallel: true, maxRunsPerHour: 12, timeoutMs: 8000 }));
  const first = claim()!; f.pin(first.id); const second = claim()!; assert.ok(second);
  assert.equal(claim(), undefined);
  assert.equal(f.store.runs(id).filter(run => run.status === 'running').reduce((sum, run) => sum + run.reservedWallTimeMs!, 0), 8000);
  const cancelledReservation = f.store.run(first.id)!.reservedWallTimeMs!;
  const cancelled = f.finish(first.id, undefined, 'cancelled', 'runner outcome uncertain');
  assert.ok(cancelled.usage.wallTimeMs >= cancelledReservation); assert.equal(claim(), undefined, 'the second active reservation leaves no free concurrent budget');
  f.runtime.recoverInterrupted(); f.store.recover();
  const charged = f.store.require(id).usage.wallTimeMs; assert.ok(charged >= 8000);
  f.store.recover(); assert.equal(f.store.require(id).usage.wallTimeMs, charged);
  assert.equal(f.store.require(id).status, 'budget_exhausted');
});

test('revision bases bind the requested published source rather than equating its new wrapper commit', t => {
  const f = setup(); t.after(() => f.db.close());
  const id = f.store.create(f.input, 'operator').work.id;
  const first = f.claim(); f.finish(first.event.id, report(first.work)); const completed = f.deliver();
  f.store.revise(id, { expectedRevision: 1, requestKey: 'new-base', request: 'Continue the published source' }, 'operator');
  const next = f.claim();
  const current = f.store.require(id), base = current.base!;
  assert.equal((base.manifest.base as { commitOid: string }).commitOid, completed.published!.commitOid);
  assert.notEqual(base.commitOid, completed.published!.commitOid);
  f.store.pinBase(next.event.id, base);
  assert.equal(f.store.require(id).base!.commitOid, base.commitOid);
});

test('public plans reserve generated stage prefixes so a future revision cannot silently drop accepted modules', t => {
  const f = setup(); t.after(() => f.db.close());
  for (const id of ['__delivery', '__repair_x', 'peer_custom', 'integrate_api']) {
    assert.throws(() => f.store.create({ ...f.input, requestKey: id, tasks: [{ ...f.input.tasks[0]!, id }] }, 'operator'), /reserved/);
  }
  const id = f.store.create(f.input, 'operator').work.id;
  assert.throws(() => f.store.revise(id, { expectedRevision: 1, requestKey: 'reserved-revision', request: 'Add legitimate API module', tasks: [{ ...f.input.tasks[0]!, id: 'integrate_api' }] }, 'operator'), /reserved/);
  assert.equal(f.store.require(id).revision, 1); assert.deepEqual(f.store.require(id).tasks.map(task => task.id), ['report']);
  const revised = f.store.revise(id, { expectedRevision: 1, requestKey: 'preserve-plan', request: 'Refine the same plan' }, 'operator').work;
  assert.deepEqual(revised.tasks.map(task => task.id), ['report']);
});

test('a retried delivery cannot combine historical successes with its current failed checks on the same tree', t => {
  const f = setup(); t.after(() => f.db.close());
  const input = workCreateSchema.parse({ ...f.input,
    acceptanceConditions: ['a', 'b'].map(id => ({ id, text: `${id} passes`, command: { executable: 'node', args: [`${id}.mjs`] } })),
    tasks: [{ ...f.input.tasks[0]!, conditionIds: ['a', 'b'] }],
  });
  const checks = (a: boolean, b: boolean) => ['a', 'b'].map((id, index) => {
    const passed = index === 0 ? a : b, output = `${id}:${passed}`;
    return { id, conditionIds: [id], summary: `check ${id}`, kind: 'command', passed, sha256: sha(output), command: { executable: 'node', args: [`${id}.mjs`], exitCode: passed ? 0 : 1, output } };
  });
  const id = f.store.create(input, 'operator').work.id;
  const module = f.claim(); f.finish(module.event.id, report(module.work, module.task.id, [], { evidence: checks(true, true) }));
  const settleDelivery = (run: ReturnType<typeof f.claim>, a: boolean, b: boolean) => {
    const receipt = f.output(run.event.id); receipt.treeOid = sha('same unchanged tree').slice(0, 40); receipt.manifest.treeOid = receipt.treeOid;
    return f.runtime.transaction(() => {
      f.runtime.markEvent(run.event.id, 'done');
      return f.store.finish(run.event.id, report(run.work, run.task.id, [], { evidence: checks(a, b) }), 'completed', undefined, receipt)!;
    });
  };
  const first = f.claim(); assert.equal(settleDelivery(first, true, false).status, 'stalled');
  f.store.resume(id, { expectedRevision: 1, requestKey: 'second-delivery', taskIds: [first.task.id], evidence: 'Verification environment changed; inspect both checks again.' }, 'operator');
  const second = f.claim(), failed = settleDelivery(second, false, true);
  assert.equal(failed.status, 'stalled', 'The earlier pass for A must not conceal the current failure for A');
  assert.equal(failed.published, undefined);
  assert.equal(failed.artifacts.some(item => item.published), false);
  f.store.resume(id, { expectedRevision: 1, requestKey: 'third-delivery', taskIds: [first.task.id], evidence: 'Both check prerequisites are now available; verify the complete result.' }, 'operator');
  const third = f.claim(); assert.equal(settleDelivery(third, true, true).status, 'completed');
});

test('a delivery question about a previously verified module pauses final delivery until the answer is applied', t => {
  const f = setup(); t.after(() => f.db.close());
  const id = f.store.create(f.input, 'operator').work.id;
  const module = f.claim(); f.finish(module.event.id, report(module.work));
  const delivery = f.claim();
  const waiting = f.finish(delivery.event.id, report(delivery.work, delivery.task.id, ['report'], {
    questions: [{ key: 'scope', question: 'Should the report include the additional samples?', options: ['Include', 'Exclude'], taskIds: ['report'] }],
  }));
  assert.equal(waiting.status, 'blocked');
  assert.equal(waiting.published, undefined);
  const decision = waiting.decisions.find(item => item.key === 'scope')!;
  assert.ok(decision.taskIds.includes(delivery.task.id), 'The final stage must consume the answer before publishing');
  f.store.answer(id, decision.id, { expectedRevision: 1, requestKey: 'resolve-delivery', answer: 'Include the additional samples.' }, 'operator');
  const resumed = f.claim(); assert.equal(resumed.task.id, delivery.task.id);
  assert.equal(f.finish(resumed.event.id, report(resumed.work, resumed.task.id, ['report'])).status, 'completed');
});
