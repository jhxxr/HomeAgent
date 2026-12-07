import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { context, git, integrationTimeoutMs, report, setupWorkspaceRunner } from './workspace-runner-fixture.js';
import { ensureSharedMemory, SHARED_MEMORY_FILES } from '../src/runner/harnesses/shared-memory.js';

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const withFailureDiagnostics = async (operation: () => Promise<void>) => {
  try { await operation(); } catch (error) { console.error(error); throw error; }
};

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
