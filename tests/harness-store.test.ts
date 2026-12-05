import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { RuntimeStore, runtimeSchema } from '../src/runtime/store.js';
import type { RuntimeSession, ScopeBinding } from '../src/runtime/types.js';

function binding(scopeKey = 'scope'): ScopeBinding {
  return { scopeKey, deviceId: `device-${scopeKey}`, projectId: `project-${scopeKey}`, enabled: true,
    allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: 1, updatedAt: 1 };
}

test('runtime session pointers migrate incrementally and round-trip across create/save/get/list/reopen', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-harness-store-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename);
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }); });
  const oldSchema = runtimeSchema
    .replace(/CREATE TABLE IF NOT EXISTS runtime_session_pointers \([\s\S]*?\n\);\n/, '')
    .replace(', decision_note TEXT', '')
    .replace(/CREATE TABLE IF NOT EXISTS runtime_hourly_runs \([\s\S]*?\n\);\n/, '');
  db.exec(oldSchema);
  db.prepare('INSERT INTO runtime_scopes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('legacy', 'legacy-device', 'legacy-project', 1, 1, 1, 1, 1, 1, 1, null, null);
  db.prepare('INSERT INTO runtime_sessions VALUES(?,?,?,?,?,?,?)').run('historic-session', 'legacy', 'idle', '[]', 0, 0, 10);

  let store = new RuntimeStore(db);
  assert.equal(store.getSession('historic-session')?.scopeKey, 'legacy');
  assert.equal(store.getSession('historic-session')?.harness, undefined);
  store.upsertScope(binding('new'));
  const session = store.createSession('new', 20, {
    harness: 'codex', model: 'gpt-5.4-mini', vendorSessionId: 'thread-42', worktreePath: 'C:/work/repo', branchName: 'ha/run-42',
    lastSummary: 'Implemented the change.', lastDiffStat: '2 files changed', turnCount: 7, runnerId: 'runner-a',
  });
  assert.equal(session.harness, 'codex');
  assert.equal(session.model, 'gpt-5.4-mini');
  session.model = 'gpt-5.4';
  session.lastSummary = 'Final summary';
  session.turnCount = 8;
  store.saveSession(session);
  assert.deepEqual(store.getSession(session.id), session);
  assert.deepEqual(store.listSessions('new'), [session]);
  assert.equal(store.listSessions().find(item => item.id === session.id)?.model, 'gpt-5.4');
  const oldApiSession = { id: session.id, scopeKey: session.scopeKey, status: session.status,
    messages: session.messages, tokenEst: session.tokenEst, followupDepth: session.followupDepth, updatedAt: session.updatedAt } as RuntimeSession;
  store.saveSession(oldApiSession);
  assert.deepEqual(store.getSession(session.id), session, 'legacy saves without pointer fields preserve existing metadata');
  const switched = store.getSession(session.id)!;
  switched.harness = 'pi';
  switched.vendorSessionId = undefined;
  let piSession = store.saveSession(switched);
  assert.equal(piSession.harness, 'pi');
  assert.equal(piSession.vendorSessionId, undefined, 'switching harness clears a stale vendor session ID');
  assert.equal(piSession.model, undefined, 'switching harness clears the previous model even when the saved object still contains it');
  assert.equal(store.getSession(session.id)?.model, undefined);
  assert.equal(store.listSessions('new')[0]?.model, undefined);
  assert.equal(piSession.worktreePath, 'C:/work/repo', 'harness switches retain the worktree');
  piSession = store.saveSession({ ...piSession, model: 'provider/pi-model', vendorSessionId: 'pi-session-9' });
  const sameHarnessLegacySave = { id: piSession.id, scopeKey: piSession.scopeKey, status: piSession.status,
    messages: piSession.messages, tokenEst: piSession.tokenEst, followupDepth: piSession.followupDepth, updatedAt: piSession.updatedAt } as RuntimeSession;
  store.saveSession(sameHarnessLegacySave);
  assert.deepEqual(store.getSession(piSession.id), piSession, 'same-harness saves preserve an omitted vendor session ID');
  assert.deepEqual(store.listSessions('new')[0], piSession);

  db.close();
  db = new DatabaseSync(filename);
  store = new RuntimeStore(db);
  assert.deepEqual(store.getSession(session.id), piSession);
  assert.equal(store.getSession('historic-session')?.id, 'historic-session');
});

test('existing session pointers gain a model column without losing their metadata', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-model-migration-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename);
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.exec(runtimeSchema.replace(', model TEXT', ''));
  assert.equal(db.prepare('PRAGMA table_info(runtime_session_pointers)').all().some(row => row.name === 'model'), false);
  db.prepare('INSERT INTO runtime_scopes VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('legacy', 'legacy-device', 'legacy-project', 1, 1, 1, 1, 1, 1, 1, null, null);
  db.prepare('INSERT INTO runtime_sessions VALUES(?,?,?,?,?,?,?)').run('legacy-session', 'legacy', 'idle', '[]', 0, 0, 10);
  db.prepare('INSERT INTO runtime_session_pointers VALUES(?,?,?,?,?,?,?,?,?)')
    .run('legacy-session', 'codex', 'legacy-thread', 'C:/work/legacy', 'ha/legacy', 'Saved summary', '1 file changed', 3, 'legacy-runner');
  db.close(); db = new DatabaseSync(filename);

  let store = new RuntimeStore(db);
  assert.equal(db.prepare('PRAGMA table_info(runtime_session_pointers)').all().find(row => row.name === 'model')?.type, 'TEXT');
  assert.equal(db.prepare('SELECT model FROM runtime_session_pointers WHERE session_id=?').get('legacy-session')?.model, null);
  const legacy: RuntimeSession = { id: 'legacy-session', scopeKey: 'legacy', status: 'idle', messages: [], tokenEst: 0,
    followupDepth: 0, updatedAt: 10, harness: 'codex', vendorSessionId: 'legacy-thread', worktreePath: 'C:/work/legacy',
    branchName: 'ha/legacy', lastSummary: 'Saved summary', lastDiffStat: '1 file changed', turnCount: 3, runnerId: 'legacy-runner' };
  assert.deepEqual(store.getSession(legacy.id), legacy);
  assert.deepEqual(store.listSessions('legacy'), [legacy]);
  const updated = store.saveSession({ ...legacy, model: 'gpt-5.4' });
  assert.deepEqual(updated, { ...legacy, model: 'gpt-5.4' });

  db.close(); db = new DatabaseSync(filename); store = new RuntimeStore(db);
  assert.equal(db.prepare('PRAGMA table_info(runtime_session_pointers)').all().filter(row => row.name === 'model').length, 1);
  assert.deepEqual(store.getSession(legacy.id), updated);
  assert.deepEqual(store.listSessions('legacy'), [updated]);
});

test('session models accept the 256-byte boundary when creating and saving', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db); store.upsertScope(binding());
  for (const model of ['x'.repeat(256), 'é'.repeat(128)]) {
    assert.equal(Buffer.byteLength(model), 256);
    const session = store.createSession('scope', 20, { harness: 'codex', model });
    assert.equal(session.model, model);
    const updated = store.saveSession({ ...session, model });
    assert.equal(updated.model, model);
    assert.equal(store.getSession(session.id)?.model, updated.model);
    assert.equal(store.listSessions('scope').find(item => item.id === session.id)?.model, updated.model);
  }
});

for (const [description, model] of [
  ['empty', ''], ['spaces only', '   '], ['tab only', '\t'], ['NUL', 'model\0suffix'],
  ['carriage return', 'model\rsuffix'], ['line feed', 'model\nsuffix'],
  ['257 ASCII bytes', 'x'.repeat(257)], ['258 UTF-8 bytes', 'é'.repeat(129)],
] as const) for (const operation of ['create', 'save'] as const) test(`session ${operation} rejects a model containing ${description}`, t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db); store.upsertScope(binding());
  const session = store.createSession('scope', 20, { harness: 'codex', model: 'gpt-5.4' });
  assert.throws(() => operation === 'create'
    ? store.createSession('scope', 20, { harness: 'codex', model })
    : store.saveSession({ ...session, model }), { message: 'Invalid session model' });
  assert.deepEqual(store.getSession(session.id), session, 'rejected metadata leaves the saved session intact');
  assert.deepEqual(store.listSessions('scope'), [session], 'rejected metadata cannot add a session');
});

test('hourly run reservations are atomic, capped, reset by hour, and durable over restart', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-run-budget-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename);
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }); });
  let store = new RuntimeStore(db);
  store.upsertScope(binding());
  const now = 1_900_000_000_000;
  for (let index = 0; index < 12; index++) assert.equal(store.reserveRun('scope', 12, now), true);
  assert.equal(store.reserveRun('scope', 12, now), false);
  assert.equal(store.runsStarted('scope', now), 12);
  assert.equal(store.reserveRun('scope', 12, now + 3_600_000), true);
  assert.equal(store.runsStarted('scope', now + 3_600_000), 1);

  db.close();
  db = new DatabaseSync(filename);
  store = new RuntimeStore(db);
  assert.equal(store.runsStarted('scope', now), 12);
  assert.equal(store.reserveRun('scope', 12, now), false);
  assert.equal(store.reserveRun('scope', 12, now + 3_600_000), true);
  assert.equal(store.runsStarted('scope', now + 3_600_000), 2);
  assert.equal(store.reserveRun('scope', 0, now + 7_200_000), false);
  assert.equal(store.runsStarted('scope', now + 7_200_000), 0);
});

test('runtime config defaults to local CLI without API credentials and retains an explicit legacy mode', () => {
  const config = loadRuntimeConfig({}, 'C:/homeagent/server.sqlite');
  assert.equal(config.executionMode, 'local_cli');
  assert.equal(config.provider, 'disabled');
  assert.equal(config.apiKey, undefined);
  assert.equal(config.defaultHarness, undefined);
  assert.equal(config.limits.maxTurnsPerRun, 20);
  assert.equal(config.limits.maxRunsPerHour, 12);
  const enabledWithoutCredentials = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true' });
  assert.equal(enabledWithoutCredentials.enabled, true);
  assert.equal(enabledWithoutCredentials.apiKey, undefined);
  const legacy = loadRuntimeConfig({ HOMEAGENT_EXECUTION_MODE: 'legacy', HOMEAGENT_DEFAULT_HARNESS: 'codex' });
  assert.equal(legacy.executionMode, 'legacy');
  assert.equal(legacy.defaultHarness, 'codex');
  assert.throws(() => loadRuntimeConfig({ HOMEAGENT_EXECUTION_MODE: 'remote' }), /EXECUTION_MODE/);
  assert.throws(() => loadRuntimeConfig({ HOMEAGENT_DEFAULT_HARNESS: 'unknown' }), /DEFAULT_HARNESS/);
});

test('hourly run reservations cannot exceed the hard ceiling and roll back with a failed claim transaction', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db); store.upsertScope(binding());
  const now = 1_900_000_000_000;
  const event = store.enqueueEvent({ scopeKey: 'scope', source: 'user', dedupeKey: 'atomic-budget', payload: {} }, now).event;
  assert.throws(() => store.reserveRun('scope', 13, now), /hourly run limit/);
  assert.throws(() => store.transaction(() => {
    assert.equal(store.claimNextPendingEvent('scope', now)?.id, event.id);
    assert.equal(store.reserveRun('scope', 12, now), true);
    throw new Error('Interrupted before dispatch');
  }), /Interrupted before dispatch/);
  assert.equal(store.getEvent(event.id)?.status, 'pending');
  assert.equal(store.runsStarted('scope', now), 0);
});

test('reopening clamps legacy pending approval TTLs to four hours without deleting historical decisions', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-approval-migration-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename), store = new RuntimeStore(db);
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }); });
  store.upsertScope(binding());
  const session = store.createSession('scope'), createdAt = Date.now();
  const call = store.createDeferred({ scopeKey: 'scope', sessionId: session.id, toolUseId: 'legacy', toolName: 'git',
    toolArgs: { args: ['push'] }, preview: { reviewed: 'unchanged' }, riskReason: 'Remote write', expiresAt: createdAt + 60000 });
  const historical = store.createDeferred({ scopeKey: 'scope', sessionId: session.id, toolUseId: 'historical', toolName: 'git',
    toolArgs: { args: ['push'] }, preview: {}, riskReason: 'Remote write', expiresAt: createdAt + 60000 });
  db.prepare('UPDATE runtime_deferred_calls SET expires_at=created_at+?').run(12 * 3600000);
  db.prepare("UPDATE runtime_deferred_calls SET state='executed',decision='approved',decision_note='Historical approval' WHERE id=?").run(historical.id);
  db.exec('PRAGMA user_version=9');
  db.close(); db = new DatabaseSync(filename); store = new RuntimeStore(db);
  const migrated = store.getDeferred(call.id)!;
  assert.equal(migrated.expiresAt, call.createdAt + 4 * 3600000);
  assert.deepEqual(migrated.toolArgs, call.toolArgs); assert.deepEqual(migrated.preview, call.preview);
  assert.equal(migrated.createdAt, call.createdAt); assert.equal(migrated.state, 'pending');
  assert.equal(store.getDeferred(historical.id)?.expiresAt, historical.createdAt + 12 * 3600000);
  assert.equal(store.getDeferred(historical.id)?.decisionNote, 'Historical approval');
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 9);
  assert.throws(() => store.createDeferred({ scopeKey: 'scope', sessionId: session.id, toolUseId: 'too-long', toolName: 'git',
    toolArgs: {}, preview: {}, riskReason: 'Remote write', expiresAt: Date.now() + 4 * 3600000 + 1000 }), /expiry/);
});
