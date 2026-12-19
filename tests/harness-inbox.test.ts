import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../src/runtime/store.js';
import { InboxWorker } from '../src/server/runtime/inbox-worker.js';
import { waitFor } from './helpers.js';

test('busy device and server slots leave durable work uncharged and wake other projects before backfill', async t => {
  const db = new DatabaseSync(':memory:'), store = new RuntimeStore(db);
  const calls: string[] = [], release = new Map<string, () => void>();
  for (const [scopeKey, deviceId] of [['a', 'one'], ['b', 'one'], ['c', 'two'], ['d', 'three']] as const) {
    store.upsertScope({ scopeKey, deviceId, projectId: scopeKey, enabled: true, allowWrites: false, allowExecution: false,
      allowGit: false, worktreeOnly: true, createdAt: 1, updatedAt: 1 });
  }
  const enqueue = (key: string, id = key) => store.enqueueEvent({ scopeKey: key, source: 'user', dedupeKey: id, payload: {} }).event;
  const a = enqueue('a'); enqueue('a', 'a2'); const b = enqueue('b'); enqueue('c'); const d = enqueue('d');
  const worker = new InboxWorker({ store, canDrain: () => true, maxRunsPerHour: 12, timeoutMs: 30000,
    maxConcurrentRuns: 2, maxConcurrentRunsPerDevice: 1,
    execute: async (_scope, event, current) => {
      calls.push(event.dedupeKey);
      await new Promise<void>(resolve => release.set(event.dedupeKey, resolve));
      return { type: 'run.finished', eventId: event.id, sessionId: current.id, outcome: 'completed', finalText: '' };
    } });
  t.after(async () => { await worker.close(); db.close(); });
  void worker.wake('a'); await waitFor(() => release.has('a'));
  await worker.wake('b'); assert.equal(worker.capacity('one').reason, 'device');
  void worker.wake('c'); await waitFor(() => release.has('c'));
  await worker.wake('d'); assert.equal(worker.capacity('three').reason, 'server');
  assert.deepEqual(calls, ['a', 'c']); assert.equal(store.getEvent(b.id)?.status, 'pending');
  assert.equal(store.getEvent(d.id)?.status, 'pending'); assert.equal(store.runsStarted('b') + store.runsStarted('d'), 0);
  release.get('a')!(); await waitFor(() => release.has('b'));
  assert.deepEqual(calls, ['a', 'c', 'b']); assert.equal(store.getEvent(a.id)?.status, 'done');
  release.get('c')!(); await waitFor(() => release.has('d'));
  assert.equal(store.runsStarted('a'), 1);
  release.get('b')!(); await waitFor(() => release.has('a2'));
  release.get('a2')!(); release.get('d')!(); await waitFor(() => !worker.activeScopeKeys().length);
  assert.deepEqual(calls, ['a', 'c', 'b', 'd', 'a2']);
  assert.equal(worker.capacity('one').used, 0);
  assert.equal(store.runsStarted('a'), 2);
});

test('an already queued follow-up survives cold approval while independent events and the approval can proceed', async t => {
  const db = new DatabaseSync(':memory:'), store = new RuntimeStore(db), calls: string[] = [];
  const scope = store.upsertScope({ scopeKey: 'runner:project', deviceId: 'runner', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 1, updatedAt: 1 });
  const session = store.createSession(scope.scopeKey);
  store.saveSession({ ...session, status: 'waiting_approval' });
  const blocked = store.enqueueEvent({ scopeKey: scope.scopeKey, source: 'timer', dedupeKey: 'follow-up', sessionId: session.id,
    payload: { kind: 'follow_up', followupDepth: 1, text: 'Inspect the earlier result' } }).event;
  const independent = store.enqueueEvent({ scopeKey: scope.scopeKey, source: 'user', dedupeKey: 'independent', payload: { text: 'An independent task' } }).event;
  const worker = new InboxWorker({ store, canDrain: () => true, maxRunsPerHour: 12, timeoutMs: 1000,
    execute: async (_scope, event, current) => {
      calls.push(event.id);
      return { type: 'run.finished', eventId: event.id, sessionId: current.id, outcome: 'completed', finalText: '' };
    } });
  t.after(async () => { await worker.close(); db.close(); });
  await worker.wake(scope.scopeKey);
  assert.deepEqual(calls, [independent.id]);
  assert.equal(store.getEvent(blocked.id)?.status, 'pending');
  assert.equal(store.getSession(session.id)?.status, 'waiting_approval');
  assert.equal(store.runsStarted(scope.scopeKey), 1);
  const approval = store.enqueueEvent({ scopeKey: scope.scopeKey, source: 'approval', dedupeKey: 'decision', sessionId: session.id,
    payload: { decision: 'rejected' } }).event;
  await worker.wake(scope.scopeKey);
  assert.deepEqual(calls, [independent.id, approval.id, blocked.id]);
  assert.equal(store.getEvent(blocked.id)?.status, 'done');
  assert.equal(store.getEvent(blocked.id)?.sessionId, session.id);
  assert.equal(store.runsStarted(scope.scopeKey), 3);
});

test('scope cancellation aborts every admitted task and enqueue-on-failure cannot restart old grants', async t => {
  const db = new DatabaseSync(':memory:'), store = new RuntimeStore(db), calls: string[] = [], signals: AbortSignal[] = [];
  const scopeKey = 'runner:cancel';
  store.upsertScope({ scopeKey, deviceId: 'runner', projectId: 'cancel', enabled: true, allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: 1, updatedAt: 1 });
  const enqueue = () => store.enqueueEvent({ scopeKey, source: 'workspace-fixture', dedupeKey: String(Math.random()), sessionId: store.createSession(scopeKey).id, payload: {} }).event;
  const first = enqueue(), second = enqueue();
  const worker = new InboxWorker({ store, canDrain: () => true, maxRunsPerHour: 12, timeoutMs: 60000,
    admit: (_event, active) => active.length < 2 ? 'compatible-fixture' : false,
    execute: async (_scope, event, _session, signal) => {
      calls.push(event.id); signals.push(signal);
      // An unresponsive provider must not keep cancelScope/close pending forever.
      return new Promise(() => {});
    },
    onFailed: () => { enqueue(); void worker.wake(scopeKey); },
  });
  t.after(async () => { await worker.close(); db.close(); });
  const running = worker.wake(scopeKey);
  await waitFor(() => calls.length === 2);
  const cancellation = worker.cancelScope(scopeKey), duringCancellation = worker.wake(scopeKey);
  await Promise.all([cancellation, duringCancellation, running]);
  assert.equal(calls.length, 2); assert.ok(signals.every(signal => signal.aborted));
  assert.equal(store.getEvent(first.id)?.status, 'failed'); assert.equal(store.getEvent(second.id)?.status, 'failed');
  assert.equal(store.listEvents(scopeKey).filter(event => event.status === 'pending').length, 2);
  assert.deepEqual(worker.activeScopeKeys(), []);
  const old = store.getScope(scopeKey)!; store.upsertScope({ ...old, enabled: false, updatedAt: 2 });
  await worker.wake(scopeKey); assert.equal(calls.length, 2);
});

test('closing the worker settles an unresponsive execution and retains unclaimed events', async t => {
  const db = new DatabaseSync(':memory:'), store = new RuntimeStore(db), scopeKey = 'runner:close'; let entered = false;
  store.upsertScope({ scopeKey, deviceId: 'runner', projectId: 'close', enabled: true, allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 1, updatedAt: 1 });
  const enqueue = (key: string) => store.enqueueEvent({ scopeKey, source: 'user', dedupeKey: key, payload: {} }).event;
  const first = enqueue('one'), second = enqueue('two');
  const worker = new InboxWorker({ store, canDrain: () => true, maxRunsPerHour: 12, timeoutMs: 60000, execute: async () => { entered = true; return new Promise(() => {}); } });
  t.after(() => db.close());
  const running = worker.wake(scopeKey); await waitFor(() => entered);
  await worker.close(); await running;
  assert.equal(store.getEvent(first.id)?.status, 'failed'); assert.equal(store.getEvent(second.id)?.status, 'pending');
});
