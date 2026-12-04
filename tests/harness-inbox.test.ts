import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../src/runtime/store.js';
import { InboxWorker } from '../src/server/runtime/inbox-worker.js';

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
