import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../src/runtime/store.js';
import { WorkspaceStore } from '../src/runtime/workspace-store.js';
import { workCreateSchema, workResultSchema, type Work, type WorkResult } from '../src/shared/workspace.js';
import type { WorkspaceGitReceipt } from '../src/shared/workspace-git.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function setup() {
  const db = new DatabaseSync(':memory:'), runtime = new RuntimeStore(db), store = new WorkspaceStore(runtime), now = Date.now();
  runtime.upsertScope({ scopeKey: 'runner:project', deviceId: randomUUID(), projectId: 'project', enabled: true, allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: now, updatedAt: now });
  const input = workCreateSchema.parse({ scopeKey: 'runner:project', requestKey: 'handoff', title: 'Deliver a report', goal: 'Usable verified report', plan: 'Implement and verify two modules', acceptanceConditions: [{ id: 'report', text: 'Report is captured', verification: 'artifact' }], tasks: [{ id: 'report', title: 'Report', instructions: 'Write report', conditionIds: ['report'] }] });
  const pin = (eventId: string) => {
    const run = store.run(eventId)!, work = store.require(run.workId);
    const original = work.nextBaseCommit ?? sha('repository base').slice(0, 40), commitOid = sha(`${work.id}:${work.revision}:base`).slice(0, 40), treeOid = sha(`tree:${original}`).slice(0, 40);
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
    const commitOid = sha(eventId).slice(0, 40), treeOid = sha(`tree:${eventId}`).slice(0, 40);
    const source = ({ ref, commitOid, treeOid, manifestDigest }: WorkspaceGitReceipt) => ({ ref, commitOid, treeOid, manifestDigest });
    return { ref: `refs/homeagent/workspaces/${work.id}/r${work.revision}/tasks/${task.id}/executions/${run.executionId}`, commitOid, treeOid, manifestDigest: sha(commitOid),
      manifest: { version: 1, kind: 'task', workId: work.id, revision: work.revision, taskId: task.id, executionId: run.executionId, treeOid, base: source(base), input: source(base), ...(task.repair ? { resolution: task.repair } : {}) } };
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
    artifacts: [{ path: `${taskId}.txt`, title: 'Report', mediaType: 'text/plain', contentBase64: Buffer.from(content).toString('base64'), bytes: Buffer.byteLength(content), sha256: sha(content) }],
    evidence: [{ id: 'captured', conditionIds, summary: 'Saved report is available', passed: true, kind: 'file', path: `${taskId}.txt`, sha256: sha(content) }], ...overrides });
}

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
  const input = workCreateSchema.parse({ ...f.input, acceptanceConditions: [{ id: 'one', text: 'First output', verification: 'artifact' }, { id: 'two', text: 'Independent output', verification: 'artifact' }], tasks: [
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
  assert.equal(recovered.tasks.find(task => task.id === 'independent')!.status, 'queued');
  f.store.recover(); assert.equal(f.runtime.listEvents().filter(event => event.status === 'pending').length, 1);
});

test('specific peer review and integration stay in one work and respect allowed engines and dependencies', t => {
  const f = setup(); t.after(() => f.db.close());
  f.store.create(f.input, 'operator'); const first = f.claim();
  f.store.delegatePeer(first.event.id, 'claude', 'Check report escaping and output format');
  f.store.delegatePeer(first.event.id, 'claude', 'Check report escaping and output format');
  assert.equal(f.store.require(first.work.id).tasks.length, 3);
  f.finish(first.event.id, report(first.work)); const review = f.claim(); assert.equal(review.task.kind, 'review'); assert.equal(review.task.harness, 'claude');
  f.finish(review.event.id, report(review.work, review.task.id, [])); const integration = f.claim(); assert.equal(integration.task.kind, 'integration');
  assert.notEqual(f.finish(integration.event.id, report(integration.work, integration.task.id, [])).status, 'completed');
  assert.equal(f.deliver().status, 'completed');
  assert.ok(f.store.runs(first.work.id).every(run => run.workId === first.work.id));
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
