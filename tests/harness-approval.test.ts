import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RuntimeStore } from '../src/runtime/store.js';
import type { RuntimeEvent, ScopeBinding } from '../src/runtime/types.js';
import { approvalDigest, canonicalApprovalArgs } from '../src/shared/approval-digest.js';
import { ApprovalGate } from '../src/server/runtime/approval-gate.js';

function binding(scopeKey = 'scope'): ScopeBinding {
  return { scopeKey, deviceId: `device-${scopeKey}`, projectId: `project-${scopeKey}`, enabled: true,
    allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: 1, updatedAt: 1 };
}
function setup(t: { after: (fn: () => void) => void }) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db);
  store.upsertScope(binding()); store.upsertScope(binding('other'));
  const session = store.createSession('scope', Date.now(), { harness: 'codex', worktreePath: 'C:/work/repo' });
  const event = store.enqueueEvent({ scopeKey: 'scope', source: 'user_ui', dedupeKey: 'request-1', sessionId: session.id, payload: { prompt: 'run safely' } }).event;
  return { db, store, session, event };
}
function ask(gate: ApprovalGate, event: RuntimeEvent, sessionId: string, scopeKey = 'scope', signal?: AbortSignal) {
  return gate.ask({ eventId: event.id, sessionId, scopeKey, harness: 'codex', toolName: 'run_command',
    toolArgs: { executable: 'git', args: ['push'], env: { GIT_TERMINAL_PROMPT: '0' } },
    worktreePath: 'C:/work/repo', riskReason: 'This command writes to a remote repository.', diffPreview: '2 files changed' }, signal);
}

test('hot decisions release the waiting call in place and never enqueue an approval replay', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => gate.close());
  const waiting = ask(gate, event, session.id);
  const call = store.listDeferred('scope')[0]!;
  assert.equal(call.toolUseId.length > 20, true);
  assert.equal(call.preview.localHarness, true);
  assert.equal(call.preview.eventId, event.id);
  assert.equal(call.preview.harness, 'codex');
  assert.equal(call.preview.worktreePath, 'C:/work/repo');
  assert.match(String(call.preview.cmdDigest), /^[a-f\d]{64}$/);
  assert.equal(store.listOutbox('scope').filter(item => item.kind === 'approval_card').length, 1);

  const resolution = gate.resolve(call.id, 'approved');
  assert.equal(resolution.event, undefined);
  assert.equal(resolution.call.decision, 'approved');
  assert.deepEqual(await waiting, { decision: 'allow', approvalId: call.id });
  assert.equal(store.listEvents('scope').length, 1, 'hot approval must not create a resume event');
  assert.equal(store.getSession(session.id)?.status, 'running');
});

test('cold approvals resume once with a scoped one-shot digest; rejected and cross-scope events never claim', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 5 });
  t.after(() => gate.close());
  const waiting = ask(gate, event, session.id);
  const call = store.listDeferred('scope')[0]!;
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });

  const resolved = gate.resolve(call.id, 'approved', 'Reviewed the proposed command.');
  assert.ok(resolved.event);
  assert.equal(resolved.call.decisionNote, 'Reviewed the proposed command.');
  const token = gate.claimResume(resolved.event!);
  assert.deepEqual(token, { cmdDigest: call.preview.cmdDigest, expiresAt: call.expiresAt });
  assert.equal(gate.claimResume(resolved.event!), undefined, 'a claimed approval cannot be consumed twice');

  const wrongScope = { ...resolved.event!, scopeKey: 'other' };
  assert.equal(gate.claimResume(wrongScope), undefined);

  const rejectedWaiting = ask(gate, event, session.id);
  const rejected = store.listDeferred('scope').find(item => item.id !== call.id)!;
  assert.deepEqual(await rejectedWaiting, { decision: 'defer', approvalId: rejected.id });
  const rejection = gate.resolve(rejected.id, 'rejected');
  assert.ok(rejection.event);
  assert.equal(gate.claimResume(rejection.event!), undefined);
});

test('close and abort release hot waiters as cold requests that remain resolvable', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 10_000 });
  const waiting = ask(gate, event, session.id);
  const call = store.listDeferred('scope')[0]!;
  gate.close();
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  const restartedGate = new ApprovalGate(store, { hotWaitMs: 100 });
  t.after(() => restartedGate.close());
  const resolved = restartedGate.resolve(call.id, 'rejected');
  assert.equal(resolved.call.decision, 'rejected');
  assert.ok(resolved.event, 'cold resolution creates a durable resume event');

  const controller = new AbortController();
  const secondEvent = store.enqueueEvent({ scopeKey: 'scope', source: 'user_ui', dedupeKey: 'request-2', sessionId: session.id, payload: {} }).event;
  const abortWaiting = ask(restartedGate, secondEvent, session.id, 'scope', controller.signal);
  const secondCall = store.listDeferred('scope').find(item => item.id !== call.id)!;
  controller.abort();
  assert.deepEqual(await abortWaiting, { decision: 'defer', approvalId: secondCall.id });
  assert.equal(store.getDeferred(secondCall.id)?.state, 'pending');
  restartedGate.close();
});

test('approval digest canonicalization ignores provider turn identifiers but binds execution fields and path', () => {
  const left = { command: 'git push', cwd: 'C:/work/repo', env: { B: '2', A: '1', ITEM_ID: 'same' }, request_id: 'r1', itemId: 'i1', turnId: 't1', nested: { value: 3 } };
  const right = { nested: { value: 3 }, env: { A: '1', B: '2', ITEM_ID: 'same' }, cwd: 'C:/work/repo', item_id: 'i2', turn_id: 't2', command: 'git push', requestId: 'r2' };
  assert.equal(canonicalApprovalArgs(left), canonicalApprovalArgs(right));
  assert.equal(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('run_command', right, 'C:/work/repo'));
  assert.notEqual(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('run_command', { ...right, command: 'git push --force' }, 'C:/work/repo'));
  assert.notEqual(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('run_command', { ...right, env: { A: '1', B: 'changed' } }, 'C:/work/repo'));
  assert.notEqual(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('run_command', { ...right, env: { ...right.env, ITEM_ID: 'different-execution-environment' } }, 'C:/work/repo'));
  assert.notEqual(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('run_command', right, 'C:/work/other'));
  assert.notEqual(approvalDigest('run_command', left, 'C:/work/repo'), approvalDigest('write_file', right, 'C:/work/repo'));
});

test('approval hot/cold configuration never extends the four-hour expiry ceiling', t => {
  const { store } = setup(t);
  assert.throws(() => new ApprovalGate(store, { ttlMs: 4 * 3600000 + 1 }), /Invalid deferred approval TTL/);
});

test('Codex replay digests ignore rewritten reasons while retaining exact execution and generic tool arguments', () => {
  const args = { command: 'git push origin feature', cwd: '/work/project', reason: 'Please push', env: { ITEM_ID: 'bound' } };
  const retried = { ...args, reason: 'Needs network access' };
  const tool = 'item/commandExecution/requestApproval';
  assert.equal(approvalDigest(tool, args, '/work/project'), approvalDigest(tool, retried, '/work/project'));
  assert.notEqual(approvalDigest(tool, args, '/work/project'), approvalDigest(tool, { ...retried, command: 'git push --force' }, '/work/project'));
  assert.notEqual(approvalDigest('custom_tool', args, '/work/project'), approvalDigest('custom_tool', retried, '/work/project'));
});

test('approval requests reject cross-scope event/session combinations and expired tokens', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 0, ttlMs: 100 });
  t.after(() => gate.close());
  await assert.rejects(gate.ask({ eventId: event.id, sessionId: session.id, scopeKey: 'other', harness: 'codex', toolName: 'git',
    toolArgs: { args: ['push'] }, worktreePath: 'C:/work/repo', riskReason: 'remote write' }), /do not match/);

  const waiting = ask(gate, event, session.id);
  const call = store.listDeferred('scope')[0]!;
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(gate.claimResume(resolved.event!), undefined);
});

test('claimResume rejects a database preview changed after approval', async t => {
  const { db, store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 0 });
  t.after(() => gate.close());
  const waiting = ask(gate, event, session.id);
  const call = store.listDeferred('scope')[0]!;
  await waiting;
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event);
  const alteredPreview = { ...call.preview, cmdDigest: 'f'.repeat(64) };
  db.prepare('UPDATE runtime_deferred_calls SET preview=? WHERE id=?').run(JSON.stringify(alteredPreview), call.id);
  assert.equal(gate.claimResume(resolved.event!), undefined);
  assert.equal(store.getDeferred(call.id)?.state, 'resolved', 'invalid preview must not consume or issue a token');
});

test('a late hot approval after run recovery persists a cold resume instead of releasing the old CLI', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => gate.close());
  store.claimNextPendingEvent('scope');
  const waiting = ask(gate, event, session.id), call = store.listDeferred('scope')[0]!;
  store.recoverInterrupted();
  assert.equal(store.getEvent(event.id)?.status, 'failed');
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event, 'recovery invalidated the in-memory execution path');
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  assert.equal(store.getDeferred(call.id)?.state, 'resolved');
  assert.deepEqual(new ApprovalGate(store).claimResume(resolved.event), { cmdDigest: call.preview.cmdDigest, expiresAt: call.expiresAt });
});

test('failed approval card persistence rolls back the approval and allows a clean retry', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => gate.close());
  const enqueue = store.enqueueOutbox.bind(store);
  const failure = t.mock.method(store, 'enqueueOutbox', (...args: Parameters<typeof enqueue>) => {
    enqueue(...args); throw new Error('Simulated outbox storage failure');
  });
  await assert.rejects(ask(gate, event, session.id), /outbox storage failure/);
  assert.equal(store.listDeferred('scope').length, 0);
  assert.equal(store.listOutbox('scope').length, 0);
  assert.deepEqual(store.getSession(session.id), session);
  failure.mock.restore();
  const waiting = ask(gate, event, session.id), call = store.listDeferred('scope')[0]!;
  gate.resolve(call.id, 'approved');
  assert.deepEqual(await waiting, { decision: 'allow', approvalId: call.id });
});

test('a hot decision cannot release an old worktree context after the session changes', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => gate.close());
  store.claimNextPendingEvent('scope');
  const waiting = ask(gate, event, session.id), call = store.listDeferred('scope')[0]!;
  store.saveSession({ ...store.getSession(session.id)!, worktreePath: 'C:/work/replacement' });
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event);
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  assert.equal(gate.claimResume(resolved.event), undefined, 'approval remains bound to the reviewed worktree');
});

test('a failed hot decision write never resolves allow and leaves the approval retryable', async t => {
  const { store, session, event } = setup(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => gate.close());
  const waiting = ask(gate, event, session.id), call = store.listDeferred('scope')[0]!;
  const resolve = store.resolveDeferredHot.bind(store);
  const failure = t.mock.method(store, 'resolveDeferredHot', (...args: Parameters<typeof resolve>) => {
    resolve(...args); throw new Error('Simulated hot decision write failure');
  });
  assert.throws(() => gate.resolve(call.id, 'approved'), /hot decision write failure/);
  assert.equal(store.getDeferred(call.id)?.state, 'pending');
  assert.equal(store.getDeferred(call.id)?.decision, null);
  assert.equal(store.getSession(session.id)?.status, 'waiting_approval');
  failure.mock.restore();
  gate.resolve(call.id, 'approved');
  assert.deepEqual(await waiting, { decision: 'allow', approvalId: call.id });
});

test('cold approval routing and one-shot consumption survive actual database restarts', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-approval-restart-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename), store = new RuntimeStore(db), gate = new ApprovalGate(store, { hotWaitMs: 1000 });
  t.after(() => {
    gate.close(); db.close();
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    rmSync(directory, { recursive: true, force: true });
  });
  store.upsertScope(binding());
  const session = store.createSession('scope', Date.now(), { harness: 'codex', worktreePath: 'C:/work/repo' });
  const event = store.enqueueEvent({ scopeKey: 'scope', source: 'user_ui', dedupeKey: 'restart-request', sessionId: session.id, payload: {} }).event;
  store.claimNextPendingEvent('scope');
  const waiting = ask(gate, event, session.id), call = store.listDeferred('scope')[0]!;
  gate.close(); await waiting; db.close();
  db = new DatabaseSync(filename); store = new RuntimeStore(db); store.recoverInterrupted(); gate = new ApprovalGate(store);
  assert.equal(store.getDeferred(call.id)?.state, 'pending');
  assert.equal(store.getSession(session.id)?.status, 'waiting_approval');
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event);
  gate.close(); db.close();
  db = new DatabaseSync(filename); store = new RuntimeStore(db); store.recoverInterrupted(); gate = new ApprovalGate(store);
  assert.equal(store.claimNextPendingEvent('scope')?.id, resolved.event.id);
  assert.deepEqual(gate.claimResume(store.getEvent(resolved.event.id)!), { cmdDigest: call.preview.cmdDigest, expiresAt: call.expiresAt });
  gate.close(); db.close();
  db = new DatabaseSync(filename); store = new RuntimeStore(db); store.recoverInterrupted(); gate = new ApprovalGate(store);
  assert.equal(gate.claimResume(resolved.event), undefined, 'an interrupted claimed token is never replayed');
  assert.equal(store.getDeferred(call.id)?.state, 'expired');
  assert.equal(store.getSession(session.id)?.status, 'idle');
  assert.throws(() => gate.resolve(call.id, 'approved'), /already been consumed/);
});
