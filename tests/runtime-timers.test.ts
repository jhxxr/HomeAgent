import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { defaultRuntimeLimits } from '../src/runtime/config.js';
import { RuntimeStore } from '../src/runtime/store.js';
import { cronRequiresPrecheck, nextCronRun, setFollowup, TimerService } from '../src/runtime/timers.js';
import type { RuntimeTimer } from '../src/runtime/types.js';

function fixture(t: { after: (fn: () => void) => void }) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db);
  store.upsertScope({ scopeKey: 'one', deviceId: 'device', projectId: 'project', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true, createdAt: 0, updatedAt: 0 });
  return { db, store };
}
function schedule(store: RuntimeStore, overrides: Partial<RuntimeTimer> = {}) {
  return store.putTimer({ id: 'schedule', scopeKey: 'one', kind: 'schedule', cronExpr: null, intervalSec: 60, sessionId: null,
    precheck: null, lastHash: null, nextRunAt: 1000, prompt: 'check CI', enabled: true, followupDepth: 0, ...overrides });
}
const local = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) => new Date(year, month - 1, day, hour, minute, second).getTime();

test('five-field cron handles lists, ranges, steps, names, leap years and Sunday aliases', () => {
  assert.equal(nextCronRun('*/15 9-17 * * MON-FRI', local(2026, 12, 4, 9, 0)), local(2026, 12, 4, 9, 15));
  assert.equal(nextCronRun('0,30 9 * * *', local(2026, 12, 4, 9, 29, 59)), local(2026, 12, 4, 9, 30));
  assert.equal(nextCronRun('0 0 29 FEB *', local(2026, 12, 4)), local(2028, 2, 29));
  assert.equal(nextCronRun('0 0 * * 7', local(2026, 12, 4)), local(2026, 12, 6));
  assert.equal(nextCronRun('0 0 1 * MON', local(2026, 12, 1, 0, 0)), local(2026, 12, 7));
  assert.equal(nextCronRun('0 0 1 JAN *', local(2026, 12, 4)), local(2027, 1, 1));
  for (const expr of ['* * * * * *', '*/0 * * * *', '60 * * * *', '0 24 * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8', '5-1 * * * *', '@daily', '0 0 31 FEB *', '0 0 * * FUNDAY']) {
    assert.throws(() => nextCronRun(expr, local(2026, 12, 4)), Error, expr);
  }
});

test('cron precheck requirements count distinct minutes even when the next pair spans overnight', () => {
  for (const expr of ['0,30 9 * * *', '*/15 9-17 * * MON-FRI', '0-1 9 1 JAN *', '1,1,2 0 * * 7', '* * * * *']) {
    assert.equal(cronRequiresPrecheck(expr), true, expr);
  }
  for (const expr of ['0 * * * *', '30 9,17 * * MON-FRI', '0,0 9 * * *', '5-5/2 * * * *', '0 0 29 FEB *']) {
    assert.equal(cronRequiresPrecheck(expr), false, expr);
  }
  assert.equal(nextCronRun('0,30 9 * * *', local(2026, 12, 4, 9, 30)), local(2026, 12, 5, 9));
  for (const expr of ['* * * *', '* * * * * *', '0 24 * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * FUNDAY', '*/0 * * * *']) {
    assert.throws(() => cronRequiresPrecheck(expr), Error, expr);
  }
});

test('interval timers skip missed runs, enqueue once, and retain persisted cadence across service restart', async t => {
  const { store, db } = fixture(t); schedule(store);
  let now = 181001;
  const service = new TimerService(store, { now: () => now });
  await service.tick(); await service.tick();
  assert.equal(store.listEvents().length, 1);
  assert.equal(store.getTimer('schedule')?.nextRunAt, 241000);
  assert.equal(store.listEvents()[0]?.sessionId, null);
  await service.close();
  const restarted = new TimerService(new RuntimeStore(db), { now: () => now });
  await restarted.tick(); assert.equal(store.listEvents().length, 1);
  now = 241000; await restarted.tick();
  assert.equal(store.listEvents().length, 2); assert.equal(store.getTimer('schedule')?.nextRunAt, 301000);
  await restarted.close();
});

test('unchanged precheck fingerprints skip model events while changed output wakes a fresh session', async t => {
  const { store } = fixture(t); const command = { executable: 'git', args: ['rev-parse', 'HEAD'], timeoutMs: 5000 };
  schedule(store, { precheck: command });
  let now = 1000, output = 'initial state', probes = 0;
  const service = new TimerService(store, { now: () => now, probe: async (scope, probe) => { probes++; assert.equal(scope.scopeKey, 'one'); assert.deepEqual(probe, command); return output; } });
  await service.tick(); assert.equal(store.listEvents().length, 1);
  assert.equal(store.getTimer('schedule')?.lastHash, createHash('sha256').update(output).digest('hex'));
  now = 61000; await service.tick(); assert.equal(store.listEvents().length, 1); assert.equal(store.getTimer('schedule')?.nextRunAt, 121000);
  now = 121000; output = 'changed state'; await service.tick();
  assert.equal(store.listEvents().length, 2); assert.equal(probes, 3);
  assert.ok(store.listEvents().every(event => event.sessionId === null));
  await service.close();
});

test('failed or unavailable probes leave due timers intact and never enqueue model work', async t => {
  const { store } = fixture(t); const timer = schedule(store, { precheck: { executable: 'check', args: [] } });
  const errors: unknown[] = []; let failing = true;
  const service = new TimerService(store, { now: () => 1000, onError: error => errors.push(error), probe: async () => { if (failing) throw new Error('Runner offline'); return 'a'.repeat(64); } });
  await service.tick(); assert.equal(errors.length, 1); assert.deepEqual(store.getTimer(timer.id), timer); assert.equal(store.listEvents().length, 0);
  failing = false; await service.tick(); assert.equal(store.listEvents().length, 1); assert.equal(store.getTimer(timer.id)?.lastHash, 'a'.repeat(64));
  await service.close();
  schedule(store, { id: 'missing-probe' }); schedule(store, { id: 'requires-probe', precheck: { executable: 'probe', args: [] } });
  const unavailable = new TimerService(store, { now: () => 1000, onError: error => errors.push(error) });
  await unavailable.tick(); assert.equal(store.getTimer('requires-probe')?.nextRunAt, 1000); assert.equal(errors.length, 2);
  await unavailable.close();
});

test('follow-ups retain their exact session and enforce five persisted chained wakeups', async t => {
  const { store } = fixture(t), session = store.createSession('one');
  let now = 10000; t.mock.method(Date, 'now', () => now);
  const service = new TimerService(store, { now: () => now });
  for (let depth = 1; depth <= 5; depth++) {
    const timer = setFollowup(store, 'one', session.id, 1, 'check training', defaultRuntimeLimits);
    assert.equal(timer.followupDepth, depth); assert.equal(store.getSession(session.id)?.followupDepth, depth);
    assert.throws(() => setFollowup(store, 'one', session.id, 1, 'duplicate branch', defaultRuntimeLimits), /already pending|chain limit/);
    await service.tick(); assert.equal(store.listEvents().length, depth - 1);
    now += 1000; await service.tick(); await service.tick();
    assert.equal(store.getTimer(timer.id)?.enabled, false);
    const event = store.listEvents()[0]!; assert.equal(event.sessionId, session.id); assert.equal(event.payload.followupDepth, depth);
  }
  assert.equal(store.listEvents().length, 5);
  assert.throws(() => setFollowup(store, 'one', session.id, 1, 'loop', defaultRuntimeLimits), /chain limit/);
  assert.throws(() => setFollowup(store, 'other', session.id, 1, 'wrong scope', defaultRuntimeLimits), /does not belong/);
  for (const delay of [0, -1, 1.5, Infinity, 604801]) assert.throws(() => setFollowup(store, 'one', session.id, delay, 'invalid', defaultRuntimeLimits), /delay/);
  await service.close();
});

test('dreaming cron creates independent sessions and validates recurrence at persistence boundary', async t => {
  const { store } = fixture(t), now = local(2026, 12, 4, 3);
  schedule(store, { kind: 'dreaming', intervalSec: null, cronExpr: '0 3 * * *', nextRunAt: now, prompt: 'organize yesterday memory' });
  const service = new TimerService(store, { now: () => now }); await service.tick();
  assert.equal(store.getTimer('schedule')?.nextRunAt, local(2026, 12, 5, 3));
  assert.equal(store.listEvents()[0]?.payload.kind, 'dreaming'); assert.equal(store.listEvents()[0]?.sessionId, null);
  assert.throws(() => schedule(store, { id: 'bad', intervalSec: 0 }), /interval/);
  assert.throws(() => schedule(store, { id: 'bad-cron', cronExpr: '*/0 * * * *', intervalSec: null }), /cron step/);
  assert.throws(() => schedule(store, { id: 'both', cronExpr: '* * * * *' }), /recurrence/);
  assert.throws(() => schedule(store, { id: 'session-schedule', sessionId: store.createSession('one').id }), /fresh session/);
  await service.close();
});

test('an administrator one-time schedule disables after one event and keeps a fresh session', async t => {
  const { store } = fixture(t);
  schedule(store, { id: 'one-time', intervalSec: null, cronExpr: null });
  const service = new TimerService(store, { now: () => 1000 });
  await service.tick(); await service.tick();
  assert.equal(store.getTimer('one-time')?.enabled, false);
  assert.equal(store.listEvents().length, 1); assert.equal(store.listEvents()[0]?.sessionId, null);
  assert.throws(() => schedule(store, { id: 'dreaming-once', kind: 'dreaming', cronExpr: null, intervalSec: null }), /dreaming requires recurrence/);
  await service.close();
});

test('overlapping pollers and ticks commit a due timer only once after asynchronous probes', async t => {
  const { store } = fixture(t); schedule(store, { precheck: { executable: 'probe', args: [] } });
  let release!: (value: string) => void;
  const output = new Promise<string>(resolve => { release = resolve; });
  const one = new TimerService(store, { now: () => 1000, probe: () => output });
  const two = new TimerService(store, { now: () => 1000, probe: () => output });
  const first = one.tick(); assert.equal(one.tick(), first); const second = two.tick();
  release('snapshot'); await Promise.all([first, second]);
  assert.equal(store.listEvents().length, 1); assert.equal(store.getTimer('schedule')?.nextRunAt, 61000);
  await Promise.all([one.close(), two.close()]);
});

test('admin changes during a probe and closing a polling service cannot consume or revive the timer', async t => {
  const { store } = fixture(t), timer = schedule(store, { precheck: { executable: 'probe', args: [] } });
  let release!: (value: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const service = new TimerService(store, { now: () => 1000, probe: () => pending });
  const tick = service.tick(); store.putTimer({ ...timer, enabled: false }); release('snapshot'); await tick;
  assert.equal(store.getTimer(timer.id)?.enabled, false); assert.equal(store.listEvents().length, 0); await service.close();
  store.putTimer(timer);
  let finish!: (value: string) => void;
  const inProgress = new TimerService(store, { now: () => 1000, probe: () => new Promise(resolve => { finish = resolve; }) });
  const work = inProgress.tick(), closing = inProgress.close(); finish('snapshot'); await Promise.all([work, closing]);
  assert.deepEqual(store.getTimer(timer.id), timer); assert.equal(store.listEvents().length, 0);
});

test('a probe result from an earlier scope binding cannot advance the timer or wake a CLI', async t => {
  const { store } = fixture(t), timer = schedule(store, { precheck: { executable: 'probe', args: [] } });
  let release!: (value: string) => void;
  const service = new TimerService(store, { now: () => 1000, probe: () => new Promise(resolve => { release = resolve; }) });
  const work = service.tick();
  store.upsertScope({ ...store.getScope('one')!, rootHash: 'a'.repeat(64), permissionRevision: 2, updatedAt: 1001 });
  release('stale output'); await work;
  assert.deepEqual(store.getTimer(timer.id), timer); assert.equal(store.listEvents().length, 0);
  await service.close();
  const restarted = new TimerService(store, { now: () => 1000, probe: async () => 'current output' });
  await restarted.tick(); assert.equal(store.listEvents().length, 1); await restarted.close();
});

test('legacy uppercase probe hashes remain unchanged after a scheduler restart', async t => {
  const { store, db } = fixture(t); schedule(store, { precheck: { executable: 'probe', args: [] } });
  db.prepare('UPDATE runtime_timers SET last_hash=? WHERE id=?').run('A'.repeat(64), 'schedule');
  const restarted = new TimerService(new RuntimeStore(db), { now: () => 1000, probe: async () => 'a'.repeat(64) });
  await restarted.tick();
  assert.equal(store.listEvents().length, 0); assert.equal(store.getTimer('schedule')?.nextRunAt, 61000);
  await restarted.close();
});

test('timer advancement, fingerprint and inbox insertion roll back together when persistence fails', async t => {
  const { store } = fixture(t), timer = schedule(store, { precheck: { executable: 'probe', args: [] } });
  const enqueueEvent = store.enqueueEvent.bind(store), errors: unknown[] = [];
  const fault = t.mock.method(store, 'enqueueEvent', (...args: Parameters<typeof store.enqueueEvent>) => {
    enqueueEvent(...args); throw new Error('Interrupted after inbox write');
  });
  const service = new TimerService(store, { now: () => 1000, probe: async () => 'changed', onError: error => errors.push(error) });
  await service.tick();
  assert.equal(errors.length, 1); assert.deepEqual(store.getTimer(timer.id), timer); assert.equal(store.listEvents().length, 0);
  fault.mock.restore(); await service.tick(); await service.tick();
  assert.equal(store.listEvents().length, 1); assert.equal(store.getTimer(timer.id)?.nextRunAt, 61000);
  await service.close();
});

test('follow-up timers remain durable while their exact session is frozen for approval', async t => {
  const { store } = fixture(t), session = store.createSession('one');
  const timer = store.putTimer({ id: 'frozen-followup', scopeKey: 'one', kind: 'follow_up', cronExpr: null, intervalSec: null,
    sessionId: session.id, precheck: null, lastHash: null, nextRunAt: 1000, prompt: 'follow up', enabled: true, followupDepth: 1 });
  store.saveSession({ ...session, status: 'waiting_approval' });
  const service = new TimerService(store, { now: () => 1000 });
  await service.tick(); assert.deepEqual(store.getTimer(timer.id), timer); assert.equal(store.listEvents().length, 0);
  store.saveSession({ ...session, status: 'idle' });
  await service.tick(); assert.equal(store.getTimer(timer.id)?.enabled, false);
  assert.equal(store.listEvents()[0]?.sessionId, session.id); await service.close();
});

test('a backwards wall clock during a probe cannot replay or regress the persisted cadence', async t => {
  const { store } = fixture(t); schedule(store, { precheck: { executable: 'probe', args: [] } });
  let now = 1000;
  const service = new TimerService(store, { now: () => now, probe: async () => { now = 0; return 'snapshot'; } });
  await service.tick();
  assert.equal(store.getTimer('schedule')?.nextRunAt, 61000);
  now = 1000; await service.tick(); assert.equal(store.listEvents().length, 1);
  await service.close();
});
