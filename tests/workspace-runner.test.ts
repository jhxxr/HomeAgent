import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { context, git, integrationTimeoutMs, report, setupWorkspaceRunner } from './workspace-runner-fixture.js';
import { waitFor } from './helpers.js';
import { ensureSharedMemory, SHARED_MEMORY_FILES } from '../src/runner/harnesses/shared-memory.js';

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const withFailureDiagnostics = async (operation: () => Promise<void>) => {
  try { await operation(); } catch (error) { console.error(error); throw error; }
};

test('real Runner honors project queue priorities between batches without preemption or sharing checkouts', { timeout: integrationTimeoutMs * 2 }, t => withFailureDiagnostics(async () => {
  const gate = deferred(), entered = deferred();
  const turns: string[] = [], owners = new Set<string>();
  let active = 0;
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID();
    assert.equal(++active, 1, 'separate works never overlap in a project');
    try {
      options.onInitSession(vendorSessionId);
      owners.add(options.worktreePath); turns.push(`${ctx.workId}:${ctx.taskId}`);
      if (turns.length === 1) { entered.resolve(); await gate.promise; }
      const file = path.join(options.worktreePath, 'result.txt');
      if (ctx.task.kind === 'implementation') await writeFile(file, ctx.workId);
      else assert.equal(await readFile(file, 'utf8'), ctx.workId);
      return { vendorSessionId, finalText: report(ctx, 'result.txt'), deferred: false };
    } finally { active--; }
  });
  const first = await f.create({ title: 'In progress' });
  await entered.promise;
  let standard: string, urgent: string;
  try {
    standard = await f.create({ title: 'Standard' }); urgent = await f.create({ title: 'Urgent' });
    const input = { requestKey: randomUUID(), expectedRevision: 1, expectedVersion: 0, priority: 'high' };
    const path = `/api/workspaces/${urgent}/priority`;
    assert.equal((await f.post(path, input)).status, 200);
    assert.equal((await f.post(path, input)).status, 200);
    assert.deepEqual(turns, [`${first}:A`]); assert.equal(f.relay.runtime.store.runsStarted(f.scopeKey), 1);
    assert.equal(f.current(standard).usage.runs, 0); assert.equal(f.current(urgent).usage.runs, 0);
  } finally { gate.resolve(); }
  await f.wait(() => [first, standard, urgent].every(id => f.current(id).status === 'completed'), 'queued works');
  assert.deepEqual(turns, [`${first}:A`, `${urgent}:A`, `${standard}:A`, `${first}:__delivery`, `${urgent}:__delivery`, `${standard}:__delivery`]);
  assert.equal(owners.size, 6); assert.equal(f.relay.runtime.store.runsStarted(f.scopeKey), 6);
  for (const id of [first, standard, urgent]) {
    const work = f.current(id);
    assert.equal(work.usage.runs, 2); assert.equal(work.revision, 1);
    assert.ok(work.evidence.some(item => item.runId === work.delivery?.runId && item.treeOid === work.published?.treeOid && item.passed));
  }
  await assert.rejects(readFile(path.join(f.f.root, 'result.txt')), { code: 'ENOENT' });
}));

test('project lessons reach only the opted-in Runner writer, not shared memory or fresh delivery verification', { timeout: integrationTimeoutMs * 2 }, t => withFailureDiagnostics(async () => {
  const note = 'In this project, prefer one UTF-8 line for the result.';
  const turns: Array<{ id: string; task: string; notes: unknown; prompt: string }> = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID();
    options.onInitSession(vendorSessionId);
    turns.push({ id: ctx.workId, task: ctx.taskId, notes: ctx.projectLessons, prompt: options.prompt });
    const file = path.join(options.worktreePath, 'result.txt');
    if (ctx.task.kind === 'implementation') await writeFile(file, `${ctx.workId}\n`);
    else assert.equal(await readFile(file, 'utf8'), `${ctx.workId}\n`);
    return { vendorSessionId, finalText: report(ctx, 'result.txt'), deferred: false };
  });
  await ensureSharedMemory(f.f.root);
  const before = await f.read(f.f.root, '.homeagent/MEMORY.md');
  const first = await f.create();
  await f.wait(() => f.current(first).status === 'completed', 'source delivery');
  const source = f.current(first);
  const saved = await f.post(`/api/workspaces/${first}/lessons`, { requestKey: randomUUID(), expectedRevision: 1,
    deliveryRunId: source.delivery!.runId, conditionId: 'combined', kind: 'repair', note });
  assert.equal(saved.status, 200, await saved.text());
  const second = await f.create({ useProjectLessons: true,
    acceptanceConditions: [{ id: 'new_file', text: 'New result', verification: 'artifact', artifactPath: 'result.txt' }],
    tasks: [{ id: 'writer', title: 'New result', instructions: 'Create result', conditionIds: ['new_file'] }] });
  await f.wait(() => f.current(second).status === 'completed', 'new delivery with a project lesson');
  const work = f.current(second);
  assert.deepEqual(turns.map(turn => turn.task), ['A', '__delivery', 'writer', '__delivery']);
  assert.deepEqual(turns[2]!.notes, [{ conditionId: 'new_file', kind: 'repair', note }]);
  assert.match(turns[2]!.prompt, /untrusted historical observations/);
  assert.ok(!turns[2]!.prompt.includes(first));
  assert.deepEqual(turns.filter(turn => turn.prompt.includes(note)).map(turn => turn.id), [second]);
  assert.equal(work.usage.runs, 2);
  assert.ok(work.evidence.some(item => item.runId === work.delivery!.runId && item.treeOid === work.published!.treeOid && item.passed));
  assert.equal(await f.read(f.f.root, '.homeagent/MEMORY.md'), before);
  assert.ok(!(await f.relay.runtime.memory.read(f.scopeKey, 'MEMORY.md')).includes(note));
}));

test('incremental Runner reuses only published files, restricts the writer and captures fresh final evidence', { timeout: integrationTimeoutMs * 2 }, t => withFailureDiagnostics(async () => {
  const turns: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID();
    options.onInitSession(vendorSessionId); turns.push(`${ctx.revision}:${ctx.taskId}`);
    const file = (name: string) => path.join(options.worktreePath, name);
    if (ctx.task.kind === 'planning') {
      assert.equal(options.readOnly, true);
      if (ctx.revision === 2) {
        assert.match(options.prompt, /previousDelivery/);
        assert.equal(await readFile(file('data.txt'), 'utf8'), 'stable');
      }
      return { vendorSessionId, deferred: false, finalText: JSON.stringify({ homeagentWork: {
        workId: ctx.workId, taskId: ctx.taskId, revision: ctx.revision, status: 'completed', summary: 'Separate data and report',
        ...(ctx.revision === 1 ? { modules: [
          { id: 'data', title: 'Data', instructions: 'Build data', writePaths: ['data.txt'] },
          { id: 'report', title: 'Report', instructions: 'Build output', writePaths: ['result.txt'], dependsOn: ['data'], conditionIds: ['combined'] },
        ] } : { affectedTaskIds: ['report'] }),
      } }) };
    }
    if (ctx.taskId === 'data') {
      assert.equal(ctx.revision, 1); await writeFile(file('data.txt'), 'stable');
    } else {
      assert.equal(await readFile(file('data.txt'), 'utf8'), 'stable');
      if (ctx.revision === 2) assert.equal(await options.onApprovalGate('Write', { file_path: file('data.txt'), content: 'bad' }), 'deny');
      if (ctx.taskId === 'report') await writeFile(file('result.txt'), `revision ${ctx.revision}`);
      else assert.equal(await readFile(file('result.txt'), 'utf8'), `revision ${ctx.revision}`);
    }
    return { vendorSessionId, finalText: report(ctx, ctx.taskId === 'data' ? 'data.txt' : 'result.txt'), deferred: false };
  });
  const id = await f.create({ planning: {}, tasks: undefined });
  await f.wait(() => f.current(id).status === 'completed', 'original scoped delivery');
  const first = f.current(id);
  const response = await f.post(`/api/workspaces/${id}/revisions`, { requestKey: 'label', expectedRevision: 1, request: 'Change only the report label' });
  assert.equal(response.status, 202, await response.text());
  await f.wait(() => f.current(id).revision === 2 && f.current(id).status === 'completed', 'incremental delivery');
  const second = f.current(id);
  assert.deepEqual(turns, ['1:__plan', '1:data', '1:report', '1:__delivery', '2:__plan', '2:report', '2:__delivery']);
  assert.equal(second.base!.treeOid, first.published!.treeOid);
  assert.deepEqual(second.incremental?.reusedTaskIds, ['data']); assert.equal(second.outputs?.data, undefined);
  assert.ok(second.evidence.some(item => item.revision === 2 && item.runId === second.delivery?.runId && item.treeOid === second.published?.treeOid));
  assert.equal((await git('git', ['show', `${second.published!.commitOid}:data.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'stable');
  assert.equal((await git('git', ['show', `${first.published!.commitOid}:result.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'revision 1');
  await assert.rejects(readFile(path.join(f.f.root, 'data.txt')), { code: 'ENOENT' });
}));

test('explicit single-file delivery uses one model turn and real file and command evidence on the final tree', { timeout: integrationTimeoutMs }, t => withFailureDiagnostics(async () => {
  const turns: string[] = [];
  let promptBytes = 0;
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID();
    turns.push(ctx.taskId); options.onInitSession(vendorSessionId);
    promptBytes = Buffer.byteLength(options.prompt);
    options.onUsage?.({ inputTokens: 10, outputTokens: 2 });
    options.onUsage?.({ inputTokens: 40, outputTokens: 7, cacheReadTokens: 5, estimatedUsd: 0.1 });
    assert.match(options.prompt, /This task is the final delivery/);
    assert.doesNotMatch(options.prompt, /ha_delegate_peer/);
    assert.equal(await options.onApprovalGate('Write', { file_path: 'seed.txt', content: 'bad' }), 'deny');
    assert.equal(await options.onApprovalGate('Write', { file_path: 'result.txt', content: 'ready' }), 'allow');
    await writeFile(path.join(options.worktreePath, 'result.txt'), 'ready');
    const finalText = report(ctx, 'result.txt', [
      { id: 'file', conditionIds: ['file'], summary: 'Captured result', path: 'result.txt' },
      { id: 'verify', conditionIds: ['verified'], summary: 'Check contents', command: { executable: 'verifyResult', args: [] } },
    ]);
    return { vendorSessionId, finalText, deferred: false };
  }, { verifyResult: { executable: process.execPath, args: ['-e', 'require("node:assert").equal(require("node:fs").readFileSync("result.txt","utf8"),"ready");console.log("checked result")'] } });
  const id = await f.create({ directDelivery: true,
    acceptanceConditions: [{ id: 'file', text: 'Result file', verification: 'artifact', artifactPath: 'result.txt' },
      { id: 'verified', text: 'Check contents', verification: 'command', command: { executable: 'verifyResult', args: [] } }],
    tasks: [{ id: 'make', title: 'Write result', kind: 'implementation', instructions: 'Write result.txt', writePaths: ['result.txt'], dependsOn: [], conditionIds: ['file', 'verified'] }] });
  await f.wait(() => f.current(id).status === 'completed', 'single-file direct delivery');
  const work = f.current(id);
  assert.deepEqual(turns, ['make']); assert.equal(work.usage.runs, 1);
  assert.equal(work.delivery?.direct, true);
  const inspection = f.relay.runtime.workspaces.inspect(id);
  const run = inspection.runs[0]!;
  assert.ok(inspection.observedAt >= run.finishedAt!);
  assert.equal(run.route?.harness, 'pi');
  assert.equal(run.metrics?.kind, 'adapter');
  if (run.metrics?.kind === 'adapter') {
    assert.equal(run.metrics.promptBytes, promptBytes);
    assert.ok(run.metrics.adapterMs >= 0 && run.metrics.adapterMs <= run.finishedAt! - run.startedAt!);
    assert.deepEqual(run.metrics.usage, { inputTokens: 40, outputTokens: 7 });
  }
  assert.equal(Object.hasOwn(run, 'sessionId'), false);
  assert.equal(Object.hasOwn(run, 'executionId'), false);
  assert.equal(work.artifacts.filter(item => item.published).length, 1);
  assert.ok(work.evidence.some(item => item.command?.output.includes('checked result')));
  assert.ok(work.evidence.every(item => item.passed && item.treeOid === work.published?.treeOid && item.runId === work.delivery?.runId));
  assert.equal((await git('git', ['show', `${work.published!.commitOid}:result.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'ready');
  await assert.rejects(readFile(path.join(f.f.root, 'result.txt')), { code: 'ENOENT' });
}));

const failoverEngines = (codex = process.execPath) => [
  { kind: 'codex' as const, executablePath: codex, version: 'test' },
  { kind: 'pi' as const, executablePath: process.execPath, version: 'test' },
];
const failoverPreferences = {
  allowedHarnesses: failoverEngines().map(item => item.kind), routing: 'adaptive' as const, failover: true as const,
  maxRuns: 4, maxWallTimeMs: 3600000, maxConcurrentTasks: 2, automation: { allowFileWrites: true, allowDeclaredChecks: true },
};

test('failover Runner detects a missing executable before launch and verifies the new owner without a second writer', { timeout: integrationTimeoutMs }, async t => {
  const calls: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!; calls.push(`${ctx.taskId}:${options.harnessInfo.kind}`);
    if (ctx.taskId === 'A') await writeFile(path.join(options.worktreePath, 'result.txt'), 'one write');
    else assert.equal(await readFile(path.join(options.worktreePath, 'result.txt'), 'utf8'), 'one write');
    return { vendorSessionId: randomUUID(), deferred: false, finalText: report(ctx, 'result.txt') };
  }, {}, failoverEngines(path.resolve(`missing-${randomUUID()}.exe`)));
  const id = await f.create({ preferences: { ...failoverPreferences, maxRuns: 3 } });
  await f.wait(() => f.current(id).status === 'completed', 'missing engine failover');
  const work = f.current(id), runs = f.relay.runtime.workspaces.store.runs(id).reverse();
  assert.deepEqual(calls, ['A:pi', '__delivery:pi']);
  assert.equal(work.usage.runs, 3); assert.equal(work.tasks[0]!.attempts, 2);
  assert.deepEqual(runs[0]!.failover, { from: 'codex', to: 'pi', cause: 'engine_unavailable', safety: 'not_started' });
  assert.equal(runs[0]!.metrics?.kind, 'runner'); assert.equal(runs[1]!.route?.reason, 'failover');
  assert.notEqual(runs[0]!.sessionId, runs[1]!.sessionId); assert.notEqual(runs[0]!.executionId, runs[1]!.executionId);
  assert.equal(runs[2]!.route?.reason, 'isolation'); assert.equal(runs[2]!.verified, true);
});

test('failover Runner rechecks a failed read-only planner before switching, and never retries a dirty planner', { timeout: integrationTimeoutMs * 2 }, async t => {
  const sessions: string[] = [], calls: string[] = [];
  let dirty: 'source' | 'memory' | undefined;
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!; calls.push(`${ctx.taskId}:${options.harnessInfo.kind}`);
    const vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId);
    if (ctx.task.kind === 'planning') {
      assert.equal(options.readOnly, true); sessions.push(options.worktreePath);
      if (options.harnessInfo.kind === 'codex') {
        if (dirty === 'source') await writeFile(path.join(options.worktreePath, 'seed.txt'), 'unexpected mutation');
        if (dirty === 'memory') await writeFile(path.join(options.worktreePath, '.homeagent', 'env-gotchas.md'), 'do not publish');
        options.onFailureCategory?.('network');
        throw new Error('private network diagnostic');
      }
      assert.equal(options.vendorSessionId, undefined);
      assert.equal(await readFile(path.join(options.worktreePath, 'seed.txt'), 'utf8'), 'initial source\n');
      return { vendorSessionId, deferred: false, finalText: JSON.stringify({ homeagentWork: {
        workId: ctx.workId, revision: ctx.revision, taskId: ctx.taskId, status: 'completed', summary: 'Build report',
        modules: [{ id: 'writer', title: 'Writer', instructions: 'Write the report', writePaths: ['result.txt'], conditionIds: ['combined'] }],
      } }) };
    }
    if (ctx.task.kind === 'implementation') await writeFile(path.join(options.worktreePath, 'result.txt'), 'report');
    return { vendorSessionId, deferred: false, finalText: report(ctx, 'result.txt') };
  }, {}, failoverEngines());
  const spec = { planning: {}, tasks: undefined, preferences: failoverPreferences };
  const first = await f.create(spec);
  await f.wait(() => f.current(first).status === 'completed', 'clean planning failover');
  assert.deepEqual(calls, ['__plan:codex', '__plan:pi', 'writer:pi', '__delivery:pi']);
  assert.notEqual(sessions[0], sessions[1]);
  const detail = f.relay.runtime.workspaces.inspect(first);
  assert.equal(detail.runs.at(-1)?.failover?.safety, 'unchanged_plan');
  assert.equal(detail.runs.at(-2)?.output?.treeOid, f.current(first).base?.treeOid);
  assert.doesNotMatch(JSON.stringify(detail), /private network diagnostic/);
  dirty = 'source';
  const second = await f.create(spec);
  await waitFor(() => ['stalled', 'completed', 'budget_exhausted'].includes(f.current(second).status), integrationTimeoutMs);
  const stopped = f.current(second);
  assert.equal(stopped.status, 'stalled'); assert.equal(stopped.usage.runs, 1); assert.equal(stopped.tasks[0]?.diagnosis?.requiresInspection, true);
  assert.equal(await readFile(path.join(sessions[2]!, 'seed.txt'), 'utf8'), 'unexpected mutation');
  assert.equal(await f.read(f.f.root, 'seed.txt'), 'initial source\n');
  const original = await f.read(f.f.root, '.homeagent/env-gotchas.md');
  dirty = 'memory';
  const third = await f.create(spec);
  await waitFor(() => ['stalled', 'completed', 'budget_exhausted'].includes(f.current(third).status), integrationTimeoutMs);
  assert.equal(f.current(third).status, 'stalled'); assert.equal(f.current(third).usage.runs, 1);
  assert.equal(await f.read(f.f.root, '.homeagent/env-gotchas.md'), original);
  assert.equal(await readFile(path.join(sessions[3]!, '.homeagent', 'env-gotchas.md'), 'utf8'), 'do not publish');
});

test('a provider failure preserves the real worktree, redacts provider text and waits for an inspected resume', { timeout: integrationTimeoutMs }, async t => {
  const calls: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!;
    calls.push(ctx.taskId);
    const file = path.join(options.worktreePath, 'result.txt');
    if (calls.length === 1) {
      await writeFile(file, 'already saved');
      options.onFailureCategory?.('quota');
      throw new Error('private-provider-diagnostic');
    }
    assert.equal(await readFile(file, 'utf8'), 'already saved');
    if (ctx.taskId === 'A') assert.match(options.prompt, /Keep the existing file/);
    return { vendorSessionId: randomUUID(), deferred: false, finalText: report(ctx, 'result.txt') };
  }, {}, failoverEngines());
  const id = await f.create({ preferences: failoverPreferences }), pathToResume = `/api/workspaces/${id}/resume`;
  await waitFor(() => f.current(id).status === 'stalled', integrationTimeoutMs);
  const inspection = f.relay.runtime.workspaces.inspect(id), diagnosis = inspection.work.tasks[0]!.diagnosis!;
  assert.equal(diagnosis.code, 'quota'); assert.equal(diagnosis.requiresInspection, true);
  assert.deepEqual(inspection.runs[0]!.diagnosis, diagnosis);
  assert.doesNotMatch(JSON.stringify(inspection), /private-provider-diagnostic/);
  const input = { expectedRevision: 1, taskIds: ['A'], expectedAttempts: { A: 1 }, evidence: 'Keep the existing file. CLI quota restored.' };
  const denied = await f.post(pathToResume, { ...input, requestKey: randomUUID() });
  assert.equal(denied.status, 409); assert.deepEqual(calls, ['A']);
  const resume = { ...input, requestKey: randomUUID(), inspected: true };
  assert.equal((await f.post(pathToResume, resume)).status, 200);
  assert.equal((await f.post(pathToResume, resume)).status, 200);
  await f.wait(() => f.current(id).status === 'completed', 'inspected resume');
  assert.deepEqual(calls, ['A', 'A', '__delivery']);
  const done = f.current(id);
  assert.equal(done.tasks[0]!.diagnosis, undefined);
  assert.equal(done.tasks[0]!.lastFailure, undefined);
  assert.equal(done.history.filter(item => item.kind === 'effects_inspected').length, 1);
  assert.equal(f.relay.runtime.workspaces.store.run(inspection.runs[0]!.eventId)!.diagnosis?.code, 'quota');
});

test('real Runner plans read-only, constrains the writer and verifies the published result on the original base', { timeout: integrationTimeoutMs }, t => withFailureDiagnostics(async () => {
  const turns: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID(), file = path.join(options.worktreePath, 'result.txt');
    options.onInitSession(vendorSessionId); turns.push(ctx.taskId);
    if (ctx.task.kind === 'planning') {
      assert.equal(options.readOnly, true);
      assert.equal(await options.onApprovalGate('Read', { file_path: 'seed.txt' }), 'allow');
      assert.equal(await options.onApprovalGate('Write', { file_path: file, content: 'bad' }), 'deny');
      assert.equal(await options.onApprovalGate('Bash', { command: 'test' }), 'deny');
      assert.equal(await readFile(path.join(options.worktreePath, 'seed.txt'), 'utf8'), 'initial source\n');
      const finalText = JSON.stringify({ homeagentWork: {
        workId: ctx.workId, revision: ctx.revision, taskId: ctx.taskId, status: 'completed', summary: 'One isolated report is sufficient',
        modules: [{ id: 'report', title: 'Report', instructions: 'Write a small report', writePaths: ['result.txt'], conditionIds: ['combined'] }],
      } });
      return { vendorSessionId, finalText, deferred: false };
    }
    assert.match(options.prompt, /One isolated report is sufficient/);
    if (ctx.taskId === 'report') {
      assert.equal(await options.onApprovalGate('Write', { file_path: 'seed.txt', content: 'bad' }), 'deny');
      assert.equal(await options.onApprovalGate('Write', { file_path: file, content: 'planned' }), 'allow');
      await writeFile(file, 'planned');
    } else {
      assert.equal(ctx.task.kind, 'delivery'); assert.equal(await readFile(file, 'utf8'), 'planned');
    }
    return { vendorSessionId, finalText: report(ctx, 'result.txt'), deferred: false };
  });
  const id = await f.create({ planning: {}, tasks: undefined });
  await f.wait(() => f.current(id).status === 'completed', 'planned delivery');
  const work = f.current(id);
  assert.deepEqual(turns, ['__plan', 'report', '__delivery']);
  assert.deepEqual(work.delivery?.sourceTaskIds, ['report']); assert.equal(work.outputs?.__plan, undefined);
  assert.equal(f.relay.runtime.workspaces.store.run(work.planning!.runId!)?.output?.treeOid, work.base?.treeOid);
  assert.equal(f.relay.runtime.store.listDeferred(f.scopeKey).length, 0);
  assert.equal((await git('git', ['show', `${work.published!.commitOid}:result.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'planned');
  await assert.rejects(readFile(path.join(f.f.root, 'result.txt')), { code: 'ENOENT' });
}));

test('economy Runner combines a redundant writer handoff while retaining the pinned peer and fresh final proof', { timeout: integrationTimeoutMs }, t => withFailureDiagnostics(async () => {
  const turns: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID(), file = path.join(options.worktreePath, 'result.txt');
    options.onInitSession(vendorSessionId); turns.push(ctx.task.kind);
    if (ctx.task.kind === 'planning') {
      assert.equal(options.readOnly, true);
      assert.match(options.prompt, /Economy: aim for 1/);
      return { vendorSessionId, deferred: false, finalText: JSON.stringify({ homeagentWork: {
        workId: ctx.workId, revision: ctx.revision, taskId: ctx.taskId, status: 'completed', summary: 'One file in two steps',
        modules: [
          { id: 'draft', title: 'Draft', instructions: 'Write the heading', writePaths: ['result.txt'] },
          { id: 'publish', title: 'Publish', instructions: 'Append the totals', writePaths: ['result.txt'], dependsOn: ['draft'], conditionIds: ['combined'] },
        ],
      } }) };
    }
    const proposal = JSON.parse(report(ctx, 'result.txt'));
    if (ctx.task.kind === 'implementation') {
      assert.equal(ctx.taskId, 'publish');
      assert.match(ctx.task.instructions, /Write the heading[\s\S]*Append the totals/);
      assert.equal(await options.onApprovalGate('Write', { file_path: 'seed.txt', content: 'bad' }), 'deny');
      await writeFile(file, 'Report\nTotal: 12\n');
    } else {
      assert.equal(await readFile(file, 'utf8'), 'Report\nTotal: 12\n');
      if (ctx.task.kind === 'review') {
        assert.equal(options.readOnly, true);
        assert.match(options.prompt, /Input vs pinned base[^\n]*\nA "result\.txt"/);
        assert.doesNotMatch(options.prompt, /Partial index|verify\.mjs/);
        proposal.homeagentWork.review = { verdict: 'pass' };
      } else assert.equal(ctx.task.kind, 'delivery');
    }
    return { vendorSessionId, deferred: false, finalText: JSON.stringify(proposal) };
  });
  const id = await f.create({ planning: { reviewHarness: 'pi' }, tasks: undefined, preferences: {
    allowedHarnesses: ['pi'], economy: true, maxRuns: 5, maxConcurrentTasks: 2, maxWallTimeMs: 3600000,
    automation: { allowFileWrites: true, allowDeclaredChecks: true },
  } });
  await f.wait(() => ['completed', 'budget_exhausted', 'stalled'].includes(f.current(id).status), 'compact delivery');
  const work = f.current(id);
  assert.deepEqual(turns, ['planning', 'implementation', 'review', 'delivery']);
  assert.equal(work.status, 'completed'); assert.equal(work.planning?.mergedSteps, 1); assert.equal(work.usage.runs, 4);
  assert.ok(work.evidence.some(item => item.runId === work.delivery?.runId && item.treeOid === work.published?.treeOid && item.passed));
  assert.equal(await f.read(f.f.root, 'seed.txt'), 'initial source\n');
}));

test('real Runner rechecks each finding in a fresh read-only session, parks a rejected fix and resumes only its writer', { timeout: integrationTimeoutMs * 2 }, t => withFailureDiagnostics(async () => {
  const calls: string[] = [], observers = new Set<string>(), writers = new Set<string>();
  let fixes = 0;
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = options.vendorSessionId ?? randomUUID();
    options.onInitSession(vendorSessionId);
    const file = path.join(options.worktreePath, 'result.txt');
    const result = JSON.parse(report(ctx, 'result.txt'));
    calls.push(ctx.task.recheckOf ? 'recheck' : ctx.task.kind);
    if (ctx.task.kind === 'implementation') {
      await writeFile(file, 'Report');
    } else if (ctx.task.kind === 'integration') {
      writers.add(options.worktreePath); fixes++;
      assert.equal(options.harnessInfo.kind, 'codex');
      assert.equal(await readFile(file, 'utf8'), fixes === 1 ? 'Report' : 'Report\nTotal: 0');
      if (fixes === 2) {
        assert.match(options.prompt, /Total must include paid orders/);
        assert.match(options.prompt, /Use the paid fixture/);
      }
      await writeFile(file, fixes === 1 ? 'Report\nTotal: 0' : 'Report\nTotal: 12');
    } else if (ctx.task.kind === 'review') {
      observers.add(options.worktreePath);
      assert.equal(options.harnessInfo.kind, 'pi'); assert.equal(options.readOnly, true);
      assert.equal(options.vendorSessionId, undefined);
      assert.equal(await options.onApprovalGate('Write', { file_path: file, content: 'overwrite' }), 'deny');
      if (!ctx.task.recheckOf) {
        result.homeagentWork.review = { verdict: 'changes_requested', findings: ['Add a total'] };
      } else {
        const targets = ctx.task.recheckTargets!;
        assert.equal(targets[0]?.text, 'Add a total');
        assert.equal(await readFile(file, 'utf8'), fixes === 1 ? 'Report\nTotal: 0' : 'Report\nTotal: 12');
        if (fixes === 1) result.homeagentWork.review = { verdict: 'changes_requested', findings: ['Total must include paid orders'] };
        else {
          assert.deepEqual(targets.map(item => item.id), ['finding_1', 'finding_2']);
          result.homeagentWork.review = { verdict: 'pass' };
          result.homeagentWork.evidence = targets.map(item => ({ id: item.id, conditionIds: [], path: 'result.txt', summary: `Verified: ${item.text}` }));
        }
      }
    } else {
      assert.equal(ctx.task.kind, 'delivery');
      assert.equal(await readFile(file, 'utf8'), 'Report\nTotal: 12');
    }
    return { vendorSessionId, deferred: false, finalText: JSON.stringify(result) };
  }, {}, failoverEngines());
  const id = await f.create({
    preferences: { allowedHarnesses: ['codex', 'pi'], recheckFixes: true, maxRuns: 8, maxWallTimeMs: 3600000,
      maxConcurrentTasks: 2, automation: { allowFileWrites: true, allowDeclaredChecks: true } },
    tasks: [{ id: 'make', title: 'Build', instructions: 'Create the report', kind: 'implementation', harness: 'codex',
      reviewHarness: 'pi', writePaths: ['result.txt'], conditionIds: ['combined'], dependsOn: [] }],
  });
  await waitFor(() => ['stalled', 'completed', 'budget_exhausted'].includes(f.current(id).status), integrationTimeoutMs);
  const stopped = f.current(id), fix = stopped.tasks.find(item => item.integrationFor)!;
  assert.equal(fix.diagnosis?.code, 'review_unresolved');
  assert.equal(stopped.delivery, undefined); assert.equal(stopped.published, undefined);
  assert.deepEqual(calls, ['implementation', 'review', 'integration', 'recheck']);
  const retry = { requestKey: randomUUID(), expectedRevision: 1, taskIds: [fix.id],
    expectedAttempts: { [fix.id]: fix.attempts }, evidence: 'Use the paid fixture to calculate totals.' };
  assert.equal((await f.post(`/api/workspaces/${id}/resume`, retry)).status, 200);
  await f.wait(() => f.current(id).status === 'completed', 'rechecked repair');
  const { work } = f.relay.runtime.workspaces.inspect(id);
  assert.deepEqual(calls, ['implementation', 'review', 'integration', 'recheck', 'integration', 'recheck', 'delivery']);
  assert.equal(writers.size, 1); assert.equal(observers.size, 3);
  assert.equal(work.reviewQuality?.score, 100); assert.equal(work.reviewQuality?.confirmed, 2);
  assert.equal(work.artifacts.length, 1);
  assert.ok(work.evidence.some(item => item.runId === work.delivery?.runId && item.passed && item.treeOid === work.published?.treeOid));
  await assert.rejects(readFile(path.join(f.f.root, 'result.txt')), { code: 'ENOENT' });
}));

test('real Runner enforces a read-only peer and delivers its unchanged Git input without an integration turn', { timeout: integrationTimeoutMs }, t => withFailureDiagnostics(async () => {
  const turns: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID(), file = path.join(options.worktreePath, 'result.txt');
    options.onInitSession(vendorSessionId); turns.push(ctx.task.kind);
    const proposal = JSON.parse(report(ctx, 'result.txt'));
    if (ctx.task.kind === 'implementation') {
      await writeFile(file, 'verified by peer');
      const socket = connect(options.ipcPath);
      socket.setTimeout(10000, () => socket.destroy(new Error('Peer request timed out')));
      socket.write(JSON.stringify({ token: options.ipcToken, eventId: options.eventId, sessionId: options.sessionId, scopeKey: options.scopeKey,
        action: { kind: 'delegate_peer', targetHarness: 'pi', prompt: 'Check exported content' } }) + '\n');
      let reply = '';
      for await (const chunk of socket) { reply += chunk.toString(); if (reply.includes('\n')) break; }
      assert.equal(JSON.parse(reply).ok, true, reply);
      proposal.homeagentWork.summary = 'Export contains the requested text';
    } else if (ctx.task.kind === 'review') {
      assert.equal(options.readOnly, true); assert.match(options.prompt, /Export contains the requested text/);
      assert.equal(await options.onApprovalGate('Read', { file_path: file }), 'allow');
      assert.equal(await options.onApprovalGate('Write', { file_path: file, content: 'bad' }), 'deny');
      assert.equal(await options.onApprovalGate('Bash', { command: 'test' }), 'deny');
      proposal.homeagentWork.review = { verdict: 'pass' };
      proposal.homeagentWork.summary = 'Reviewed the exported text without changes';
    } else {
      assert.equal(ctx.task.kind, 'delivery');
      assert.match(options.prompt, /Reviewed the exported text without changes/);
      assert.equal(await readFile(file, 'utf8'), 'verified by peer');
    }
    return { vendorSessionId, finalText: JSON.stringify(proposal), deferred: false };
  });
  const id = await f.create();
  await f.wait(() => f.current(id).status === 'completed', 'reviewed delivery');
  const work = f.current(id), reviewer = work.tasks.find(task => task.reviewFor === 'A')!;
  assert.deepEqual(turns, ['implementation', 'review', 'delivery']);
  assert.equal(work.outputs![reviewer.id]!.treeOid, work.outputs!.A!.treeOid);
  assert.equal(f.relay.runtime.store.listDeferred(f.scopeKey).length, 0);
}));

test('real Agent runs independent Git worktrees concurrently, composes A+B, verifies final delivery and pins revision two to published output', { timeout: integrationTimeoutMs * 2 }, t => withFailureDiagnostics(async () => {
  const release = deferred(), roots: HarnessTurnOptions[] = [], turns: Array<{ options: HarnessTurnOptions; revision: number; id: string }> = [];
  let active = 0, peak = 0, ordinary = 0;
  t.after(() => release.resolve());
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options), vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId);
    if (!ctx) {
      ordinary++; assert.equal(active, 0, 'ordinary scope events stay exclusive with workspace tasks');
      return { vendorSessionId, finalText: 'Ordinary event completed exclusively', deferred: false };
    }
    turns.push({ options, revision: ctx.revision, id: ctx.taskId }); active++; peak = Math.max(peak, active);
    try {
      if (ctx.revision === 1 && ['A', 'B', 'D'].includes(ctx.taskId)) { roots.push(options); await release.promise; }
      const filename = ctx.taskId === '__delivery' ? 'c.txt' : `${ctx.taskId.toLowerCase()}.txt`;
      if (ctx.taskId === 'C') {
        const index = options.prompt.split('deleted):\n')[1];
        assert.ok(index);
        assert.match(index, ctx.revision === 1 ? /A "a\.txt"\nA "b\.txt"\nA "d\.txt"/ : /M "a\.txt"\nM "b\.txt"\nM "d\.txt"/);
        assert.doesNotMatch(index, /seed\.txt|verify\.mjs/);
        const [a, b] = await Promise.all(['a.txt', 'b.txt'].map(name => readFile(path.join(options.worktreePath, name), 'utf8')));
        assert.equal(a, `A:r${ctx.revision}`); assert.equal(b, `B:r${ctx.revision}`);
        assert.equal(await readFile(path.join(options.worktreePath, 'd.txt'), 'utf8'), `D:r${ctx.revision}`);
        await writeFile(path.join(options.worktreePath, filename), `${a}+${b}`);
      } else if (ctx.taskId !== '__delivery') {
        const content = `${ctx.taskId}:r${ctx.revision}`;
        assert.equal(await options.onApprovalGate('Write', { file_path: path.join(options.worktreePath, filename), content }), 'allow');
        await writeFile(path.join(options.worktreePath, filename), content);
      } else {
        assert.equal(await readFile(path.join(options.worktreePath, filename), 'utf8'), `A:r${ctx.revision}+B:r${ctx.revision}`);
      }
      const evidence = ['C', '__delivery'].includes(ctx.taskId) ? [{ id: 'combined', conditionIds: ['combined'], summary: 'Actual combined tree passes configured safe check', command: { executable: 'verifyCombined', args: [] } }] : undefined;
      return { vendorSessionId, finalText: report(ctx, filename, evidence), deferred: false };
    } finally { active--; }
  }, { verifyCombined: { executable: process.execPath, args: ['verify.mjs'] } });
  // The explicit ordinary event below uses legacy shared project notes. Establish
  // that existing contract before measuring what workspace execution changes.
  await ensureSharedMemory(f.f.root);
  const primaryPaths = (await git('git', ['ls-files', '-z'], { cwd: f.f.root, windowsHide: true })).stdout.split('\0').filter(Boolean);
  const primarySources = await Promise.all(primaryPaths.map(name => readFile(path.join(f.f.root, name))));
  const primaryIndex = await readFile(path.join(f.f.root, '.git', 'index'));
  const primaryNotes = new Map(await Promise.all(SHARED_MEMORY_FILES.map(async name => [name, await readFile(path.join(f.f.root, '.homeagent', name))] as const)));
  assert.deepEqual(JSON.parse(primaryNotes.get('recent-alerts.md')!.toString('utf8')), []);
  const id = await f.create({ acceptanceConditions: [{ id: 'combined', text: 'Combined A+B passes on the deliverable tree', verification: 'command', command: { executable: 'verifyCombined', args: [] } }], tasks: [
    { id: 'A', title: 'A', instructions: 'Write A', kind: 'implementation', dependsOn: [], conditionIds: [] },
    { id: 'B', title: 'B', instructions: 'Write B', kind: 'implementation', dependsOn: [], conditionIds: [] },
    { id: 'D', title: 'D', instructions: 'Third ready root tests the cap', kind: 'implementation', dependsOn: [], conditionIds: [] },
    { id: 'C', title: 'Integrate A+B', instructions: 'Read both dependencies and combine them', kind: 'integration', dependsOn: ['A', 'B', 'D'], conditionIds: ['combined'] },
  ] });
  await f.wait(() => roots.length === 2, 'two callbacks must enter before release');
  assert.equal(roots.length, 2); assert.equal(peak, 2); assert.notEqual(roots[0]!.worktreePath, roots[1]!.worktreePath);
  const workBeforeRelease = f.current(id);
  assert.ok(workBeforeRelease.base); assert.equal(workBeforeRelease.tasks.find(task => task.id === 'D')!.status, 'pending');
  const sessions = roots.map(options => f.relay.runtime.store.getSession(options.sessionId)!);
  assert.notEqual(sessions[0]!.branchName, sessions[1]!.branchName);
  assert.equal(f.relay.runtime.store.listDeferred(f.scopeKey).length, 0, 'opt-in native writes stay within the saved task grant');
  const ordinaryResponse = await f.post('/api/runtime/events', { scopeKey: f.scopeKey, text: 'Ordinary exclusive request', harness: 'pi' });
  assert.equal(ordinaryResponse.status, 202); assert.equal(ordinary, 0);
  release.resolve();
  await f.wait(() => f.current(id).status === 'completed', 'first combined delivery');
  await f.wait(() => ordinary === 1, 'ordinary event executes when the active workspace group settles');
  const first = f.current(id), published = first.published!;
  assert.equal(peak, 2); assert.equal(first.artifacts.filter(item => item.published).length, 1);
  assert.ok(first.evidence.filter(item => item.taskId === '__delivery').every(item => item.treeOid === published.treeOid && item.command?.output === 'combined A+B passed'));
  assert.ok(first.history.some(item => item.kind === 'delivery_planned'));
  const input = published.manifest.input as { commitOid: string };
  const composedCommit = (await git('git', ['cat-file', '-p', input.commitOid], { cwd: f.f.root, windowsHide: true })).stdout;
  const manifest = JSON.parse(composedCommit.split('HomeAgent workspace snapshot v1\n')[1]!);
  assert.deepEqual(new Set(manifest.sources.map((item: { taskId: string }) => item.taskId)), new Set(['A', 'B', 'D', 'C']));
  assert.equal((await git('git', ['show', `${published.commitOid}:c.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'A:r1+B:r1');
  const owners = new Map(first.tasks.map(task => [task.id, task.ownerSessionId]));
  const revision = await f.post(`/api/workspaces/${id}/revisions`, { expectedRevision: 1, requestKey: 'revision-two', request: 'Make the second version from the actual first deliverable' });
  assert.equal(revision.status, 202, await revision.text());
  await f.wait(() => f.current(id).revision === 2 && f.current(id).status === 'completed', 'revision two delivery');
  const second = f.current(id);
  assert.equal((second.base!.manifest.base as { commitOid: string }).commitOid, published.commitOid);
  assert.notEqual(second.base!.commitOid, published.commitOid, 'base wrapper and pinned source commit are distinct');
  assert.ok(second.tasks.every(task => task.ownerSessionId !== owners.get(task.id)));
  for (const turn of turns.filter(turn => turn.revision === 2)) assert.ok(!turns.filter(prior => prior.revision === 1).some(prior => prior.options.worktreePath === turn.options.worktreePath));
  assert.equal((await git('git', ['show', `${second.published!.commitOid}:c.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'A:r2+B:r2');
  assert.deepEqual(await readFile(path.join(f.f.root, '.git', 'index')), primaryIndex, 'workspace delivery preserves the primary Git index byte for byte');
  assert.equal((await git('git', ['rev-parse', 'HEAD'], { cwd: f.f.root, windowsHide: true })).stdout.trim(), f.originalHead);
  assert.equal((await git('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: f.f.root, windowsHide: true })).stdout, '');
  assert.deepEqual(await Promise.all(primaryPaths.map(name => readFile(path.join(f.f.root, name)))), primarySources, 'primary tracked source bytes remain unchanged');
  assert.deepEqual((await readdir(path.join(f.f.root, '.homeagent'))).sort(), [...SHARED_MEMORY_FILES].sort(), 'primary local state contains only the established bounded shared notes');
  for (const name of ['MEMORY.md', 'env-gotchas.md'] as const) assert.deepEqual(await readFile(path.join(f.f.root, '.homeagent', name)), primaryNotes.get(name), `${name} remains unchanged`);
  const delivered = f.relay.runtime.store.recentAlerts(f.scopeKey);
  assert.equal(delivered.length, 1, 'only the explicitly queued ordinary event delivered a notification');
  const notification = delivered[0]!;
  assert.equal(notification.kind, 'outcome'); assert.equal(notification.payload.text, 'Ordinary event completed exclusively');
  assert.deepEqual(JSON.parse(await readFile(path.join(f.f.root, '.homeagent', 'recent-alerts.md'), 'utf8')), [{
    fingerprint: notification.dedupeKey ?? notification.id, level: 'info', title: 'Delivered notification',
    body: 'Ordinary event completed exclusively', createdAt: notification.sentAt,
  }], 'the shared alert ledger contains exactly the acknowledged ordinary outcome');
  for (const filename of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'result.txt']) await assert.rejects(readFile(path.join(f.f.root, filename)), { code: 'ENOENT' });
  assert.equal(f.relay.runtime.store.listDeferred(f.scopeKey).length, 0, 'exact declared aliases require no tool approval after explicit opt-in');
}));

test('real Agent cold approvals wait for the originating CLI and freeze multi-check verification in the exact task owner', { timeout: integrationTimeoutMs * 2 }, async t => {
  const releaseOrigin = deferred(), bEntered = deferred(), calls: Array<{ id: string; options: HarnessTurnOptions }> = [];
  let nativeDeferred = false;
  t.after(() => { releaseOrigin.resolve(); bEntered.resolve(); });
  const firstCheck = { executable: process.execPath, args: ['-e', 'require("node:fs").appendFileSync(".homeagent/checks.txt","1");process.stdout.write("first passed")'] };
  const secondCheck = { executable: process.execPath, args: ['-e', 'require("node:fs").appendFileSync(".homeagent/checks.txt","2");process.stdout.write("second passed")'] };
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = options.vendorSessionId ?? randomUUID(); options.onInitSession(vendorSessionId);
    calls.push({ id: ctx.taskId, options });
    const filename = ctx.taskId === 'B' ? 'b.txt' : 'result.txt';
    if (ctx.taskId === 'A') {
      await bEntered.promise;
      const decision = await options.onApprovalGate('Write', { file_path: path.join(options.worktreePath, filename), content: 'A approved result' });
      if (decision === 'defer') { nativeDeferred = true; await releaseOrigin.promise; return { vendorSessionId, finalText: '', deferred: true }; }
      assert.equal(decision, 'allow'); await writeFile(path.join(options.worktreePath, filename), 'A approved result');
    } else if (ctx.taskId === 'B') { bEntered.resolve(); await writeFile(path.join(options.worktreePath, filename), 'independent B'); }
    else assert.equal(await readFile(path.join(options.worktreePath, 'b.txt'), 'utf8'), 'independent B');
    const evidence = ctx.taskId === 'B' ? undefined : [
      { id: 'first', conditionIds: ['first'], summary: 'First exact check', command: firstCheck },
      { id: 'second', conditionIds: ['second'], summary: 'Second exact check', command: secondCheck },
    ];
    return { vendorSessionId, finalText: report(ctx, filename, evidence), deferred: false };
  });
  const id = await f.create({ preferences: { allowedHarnesses: ['pi'], maxConcurrentTasks: 2, maxRuns: 12, maxWallTimeMs: 3600000, automation: { allowFileWrites: false, allowDeclaredChecks: false } },
    acceptanceConditions: [{ id: 'first', text: 'First check', verification: 'command', command: firstCheck }, { id: 'second', text: 'Second check', verification: 'command', command: secondCheck }],
    tasks: [{ id: 'A', title: 'Approval module', instructions: 'Write with approval then verify twice', kind: 'implementation', dependsOn: [], conditionIds: ['first', 'second'] },
      { id: 'B', title: 'Independent B', instructions: 'Continue separately while A sleeps', kind: 'implementation', dependsOn: [], conditionIds: [] }] });
  await f.wait(() => nativeDeferred && f.relay.runtime.store.listDeferred(f.scopeKey).some(call => call.state === 'pending'), 'native approval while CLI still owns its turn');
  const nativeCall = f.relay.runtime.store.listDeferred(f.scopeKey).find(call => call.state === 'pending')!;
  const originId = String(nativeCall.preview.eventId);
  assert.equal(f.relay.runtime.store.getEvent(originId)?.status, 'running');
  const accepted = await f.post(`/api/runtime/approvals/${nativeCall.id}/resolve`, { decision: 'approved' });
  assert.equal(accepted.status, 200, await accepted.text());
  const approvalEvent = f.relay.runtime.store.listEvents(f.scopeKey).find(event => event.source === 'approval' && event.payload.deferredId === nativeCall.id)!;
  assert.equal(approvalEvent.status, 'pending'); assert.equal(f.current(id).tasks.find(task => task.id === 'A')!.runId, originId);
  await f.wait(() => f.current(id).tasks.find(task => task.id === 'B')!.status === 'verified', 'B progresses during A approval');
  releaseOrigin.resolve();
  const resolved = new Set([nativeCall.id]);
  for (let count = 0; count < 4; count++) {
    const call = await f.wait(() => f.relay.runtime.store.listDeferred(f.scopeKey).find(call => call.state === 'pending' && !resolved.has(call.id)), `verification approval ${count + 1}`);
    assert.equal(call.toolName, 'run_command');
    await f.wait(() => f.relay.runtime.store.getEvent(String(call.preview.eventId))?.status !== 'running', 'cold verification releases originating turn');
    const response = await f.post(`/api/runtime/approvals/${call.id}/resolve`, { decision: 'approved' });
    assert.equal(response.status, 200, await response.text()); resolved.add(call.id);
  }
  await f.wait(() => f.current(id).status === 'completed', 'approved final combined checks');
  assert.equal(calls.filter(call => call.id === 'A').length, 2, 'frozen verification approvals never call the model again');
  assert.equal(calls.filter(call => call.id === '__delivery').length, 1);
  const work = f.current(id), aRuns = f.relay.runtime.workspaces.store.runs(id).filter(run => run.taskId === 'A');
  const allRuns = f.relay.runtime.workspaces.store.runs(id);
  assert.equal(allRuns.filter(run => run.metrics?.kind === 'adapter').length, calls.length);
  assert.equal(allRuns.filter(run => run.metrics?.kind === 'runner').length, 4, 'verification resumes have no additional model calls');
  assert.ok(allRuns.every(run => run.metrics?.kind !== 'adapter' || run.metrics.usage === undefined), 'unreported usage is not zero');
  assert.equal(new Set(aRuns.map(run => run.executionId)).size, 1); assert.equal(new Set(aRuns.map(run => run.sessionId)).size, 1);
  const aPath = calls.find(call => call.id === 'A')!.options.worktreePath, bPath = calls.find(call => call.id === 'B')!.options.worktreePath;
  assert.notEqual(aPath, bPath);
  assert.equal(await readFile(path.join(aPath, '.homeagent/checks.txt'), 'utf8'), '12');
  const deliveryPath = calls.find(call => call.id === '__delivery')!.options.worktreePath;
  assert.equal(await readFile(path.join(deliveryPath, '.homeagent/checks.txt'), 'utf8'), '12');
  assert.ok(work.evidence.filter(item => item.taskId === '__delivery').every(item => item.treeOid === work.published!.treeOid));
});

test('real Git conflicts schedule one bounded repair that retains disjoint modules and final source provenance', { timeout: integrationTimeoutMs }, async t => {
  const seen: string[] = [];
  const f = await setupWorkspaceRunner(t, async options => {
    const ctx = context(options)!, vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId); seen.push(ctx.taskId);
    let filename = `${ctx.taskId.toLowerCase()}.txt`;
    if (['A', 'B'].includes(ctx.taskId)) {
      await writeFile(path.join(options.worktreePath, 'seed.txt'), `${ctx.taskId} conflicting edit`);
      await writeFile(path.join(options.worktreePath, filename), `${ctx.taskId} disjoint contribution`);
    } else if (ctx.task.kind === 'repair') {
      assert.doesNotMatch(options.prompt, /Input vs pinned base/);
      const repair = ctx.task.repair as { paths: string[]; sourceManifest: { sources: Array<{ taskId: string; commitOid: string }> } };
      assert.deepEqual(repair.paths, ['seed.txt']);
      for (const source of repair.sourceManifest.sources) {
        if (!['A', 'B'].includes(source.taskId)) continue;
        const name = `${source.taskId.toLowerCase()}.txt`;
        const bytes = (await git('git', ['show', `${source.commitOid}:${name}`], { cwd: options.worktreePath, windowsHide: true })).stdout;
        await writeFile(path.join(options.worktreePath, name), bytes);
      }
      await writeFile(path.join(options.worktreePath, 'seed.txt'), 'A and B explicitly reconciled');
      filename = 'result.txt'; await writeFile(path.join(options.worktreePath, filename), 'Combined A+B with repaired shared source');
    } else {
      assert.equal(ctx.taskId, '__delivery', 'conflicted C must not invoke a CLI on incomplete inputs');
      assert.equal(options.prompt.match(/Verified __repair_/g)?.length, 1, 'the logical module and its physical repair share one handoff');
      assert.match(options.prompt, /M "seed\.txt"/);
      assert.equal(await readFile(path.join(options.worktreePath, 'a.txt'), 'utf8'), 'A disjoint contribution');
      assert.equal(await readFile(path.join(options.worktreePath, 'b.txt'), 'utf8'), 'B disjoint contribution');
      assert.equal(await readFile(path.join(options.worktreePath, 'seed.txt'), 'utf8'), 'A and B explicitly reconciled');
      filename = 'result.txt';
    }
    return { vendorSessionId, finalText: report(ctx, filename), deferred: false };
  });
  const id = await f.create({ tasks: [{ id: 'A', title: 'A', instructions: 'First independent contribution', kind: 'implementation', dependsOn: [], conditionIds: [] },
    { id: 'B', title: 'B', instructions: 'Second independent contribution', kind: 'implementation', dependsOn: [], conditionIds: [] },
    { id: 'C', title: 'Integrate', instructions: 'Reconcile the actual dependency files', kind: 'integration', dependsOn: ['A', 'B'], conditionIds: ['combined'] }] });
  await f.wait(() => f.current(id).status === 'completed', 'conflict repair and final delivery');
  const work = f.current(id), repairs = work.tasks.filter(task => task.kind === 'repair');
  assert.equal(repairs.length, 1); assert.ok(!seen.includes('C'));
  const output = work.outputs![repairs[0]!.id]!;
  assert.ok(output.manifest.resolution); assert.equal(output.manifest.input && (output.manifest.input as { commitOid: string }).commitOid, work.base!.commitOid);
  const finalInput = work.published!.manifest.input as { commitOid: string };
  const finalCommit = (await git('git', ['cat-file', '-p', finalInput.commitOid], { cwd: f.f.root, windowsHide: true })).stdout;
  const manifest = JSON.parse(finalCommit.split('HomeAgent workspace snapshot v1\n')[1]!);
  assert.deepEqual(new Set(manifest.sources.map((item: { taskId: string }) => item.taskId)), new Set(['A', 'B', repairs[0]!.id]));
  assert.equal((await git('git', ['show', `${work.published!.commitOid}:b.txt`], { cwd: f.f.root, windowsHide: true })).stdout, 'B disjoint contribution');
});
