import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { defaultRuntimeLimits, loadRuntimeConfig } from '../src/runtime/config.js';
import { RuntimeStore, runtimeSchema } from '../src/runtime/store.js';
import type { RuntimeSession, ScopeBinding } from '../src/runtime/types.js';
import { ApprovalGate } from '../src/server/runtime/approval-gate.js';

function binding(scopeKey = 'one', enabled = true): ScopeBinding {
  return { scopeKey, deviceId: 'device', projectId: scopeKey, enabled, allowWrites: false, allowExecution: false,
    allowGit: false, worktreeOnly: true, createdAt: 1, updatedAt: 1 };
}
function fixture(t: { after: (fn: () => void) => void }) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new RuntimeStore(db);
  store.upsertScope(binding()); store.upsertScope(binding('two'));
  return { store, db };
}
function approval(store: RuntimeStore, session: RuntimeSession, toolUseId = 'tool-1', expiresAt = Date.now() + 60000) {
  return store.createDeferred({ scopeKey: session.scopeKey, sessionId: session.id, toolUseId, toolName: 'git',
    toolArgs: { args: ['push'], nested: { exact: '保存内容' } }, riskReason: 'Remote write', preview: { hash: 'abc' }, expiresAt });
}
function localApproval(store: RuntimeStore, gate: ApprovalGate, dedupeKey = 'local-request') {
  const session = store.createSession('one', Date.now(), { harness: 'codex', worktreePath: 'C:/work/repo' });
  const event = store.enqueueEvent({ scopeKey: 'one', source: 'user_ui', dedupeKey, sessionId: session.id, payload: {} }).event;
  const waiting = gate.ask({ eventId: event.id, sessionId: session.id, scopeKey: 'one', harness: 'codex',
    toolName: 'run_command', toolArgs: { executable: 'git', args: ['push'] }, worktreePath: 'C:/work/repo', riskReason: 'Remote write' });
  const call = store.listDeferred('one').find(value => value.sessionId === session.id)!;
  return { session, event, waiting, call };
}

test('v2 schema is repeatable, self-contained, and leaves legacy records and schema version intact', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec("PRAGMA user_version=1; CREATE TABLE records(bucket TEXT,id TEXT,data TEXT); INSERT INTO records VALUES('jobs','old','{\"historical\":true}')");
  const sql = readFileSync(new URL('../src/server/db/schema-v2.sql', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
  assert.equal(sql.replace(/^--.*\n/gm, '').trim(), runtimeSchema.trim());
  db.exec(sql); const store = new RuntimeStore(db); new RuntimeStore(db);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
  assert.equal(db.prepare('SELECT data FROM records').get()!.data, '{"historical":true}');
  store.upsertScope(binding('disabled', false));
  assert.equal(store.getScope('disabled')?.enabled, false);
  assert.throws(() => store.upsertScope({ ...binding('collision'), projectId: 'disabled' }), /already bound/);
  assert.throws(() => store.upsertScope({ ...binding('disabled'), projectId: 'different' }), /cannot be rebound/);
  store.upsertScope({ ...binding('disabled'), createdAt: 200, updatedAt: 201 });
  assert.equal(store.getScope('disabled')?.createdAt, 1);
});

test('inbox dedupe is globally source-bound and notifications occur only after successful outer commit', t => {
  const { store, db } = fixture(t);
  const observed: string[] = [];
  store.on('event', value => { assert.equal(db.isTransaction, false); observed.push(value.id); });
  const first = store.enqueueEvent({ scopeKey: 'one', source: 'webhook', dedupeKey: 'delivery-1', payload: { nested: { b: 2, a: '你好' } } }, 10);
  assert.equal(first.inserted, true);
  assert.deepEqual(store.enqueueEvent({ scopeKey: 'one', source: 'webhook', dedupeKey: 'delivery-1', payload: { nested: { a: '你好', b: 2 } } }, 20), { event: first.event, inserted: false });
  assert.throws(() => store.enqueueEvent({ scopeKey: 'two', source: 'webhook', dedupeKey: 'delivery-1', payload: first.event.payload }), /Conflicting/);
  assert.throws(() => store.enqueueEvent({ scopeKey: 'one', source: 'webhook', dedupeKey: 'delivery-1', payload: { different: true } }), /Conflicting/);
  store.transaction(() => {
    store.transaction(() => { store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'nested', payload: {} }); });
    assert.equal(observed.length, 1);
  });
  assert.equal(observed.length, 2);
  assert.throws(() => store.transaction(() => {
    store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'rolled-back', payload: {} });
    throw new Error('abort');
  }), /abort/);
  assert.equal(store.listEvents().length, 2); assert.equal(observed.length, 2);
  assert.throws(() => store.transaction(() => Promise.resolve('unsupported')), /synchronous/);
  assert.equal(db.isTransaction, false);
});

test('claims serialize each scope and exact session routing persists before processing', t => {
  const { store } = fixture(t);
  store.upsertScope(binding('disabled', false));
  const first = store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'a', payload: { text: 'first' } }, 10).event;
  const second = store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'b', payload: {} }, 10).event;
  store.enqueueEvent({ scopeKey: 'two', source: 'user', dedupeKey: 'c', payload: {} }, 10);
  store.enqueueEvent({ scopeKey: 'disabled', source: 'user', dedupeKey: 'd', payload: {} }, 10);
  assert.deepEqual(store.pendingScopes(), ['one', 'two']);
  assert.equal(store.claimNextPendingEvent('disabled'), undefined);
  assert.equal(store.claimNextPendingEvent('one', 20)?.id, first.id);
  assert.equal(store.claimNextPendingEvent('one', 21), undefined);
  assert.equal(store.claimNextPendingEvent('two', 21)?.scopeKey, 'two');
  const local = store.createSession('one', 20), foreign = store.createSession('two', 20);
  assert.throws(() => store.bindEventSession(first.id, foreign.id), /does not belong/);
  store.bindEventSession(first.id, local.id); store.bindEventSession(first.id, local.id);
  assert.equal(store.getEvent(first.id)?.sessionId, local.id);
  assert.throws(() => store.bindEventSession(first.id, store.createSession('one').id), /already bound/);
  store.markEvent(first.id, 'done', undefined, 25);
  assert.equal(store.claimNextPendingEvent('one', 30)?.id, second.id);
  assert.equal(store.listEvents('one', 1).length, 1);
  for (const source of ['webhook', 'webhook.github', 'schedule', 'dreaming', 'timer']) {
    assert.throws(() => store.enqueueEvent({ scopeKey: 'one', source, dedupeKey: source, sessionId: local.id, payload: {} }), /fresh session/);
  }
  assert.throws(() => store.enqueueEvent({ scopeKey: 'one', source: 'reply', dedupeKey: 'foreign', sessionId: foreign.id, payload: {} }), /does not belong/);
  assert.equal(store.enqueueEvent({ scopeKey: 'one', source: 'reply', dedupeKey: 'reply', sessionId: local.id, payload: {} }).event.sessionId, local.id);
});

test('legacy-owned transactions cannot wake workers with uncommitted or rolled-back inbox events', async t => {
  const { store, db } = fixture(t), observed: string[] = [];
  store.on('event', value => { assert.equal(db.isTransaction, false); observed.push(value.dedupeKey); });
  db.exec('BEGIN IMMEDIATE');
  store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'external-rollback', payload: {} });
  assert.equal(observed.length, 0); db.exec('ROLLBACK');
  await Promise.resolve(); assert.equal(observed.length, 0);
  db.exec('BEGIN IMMEDIATE');
  store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'external-commit', payload: {} });
  assert.equal(observed.length, 0); db.exec('COMMIT');
  await Promise.resolve(); assert.deepEqual(observed, ['external-commit']);
  assert.equal(store.listEvents().length, 1);
});

test('sessions round-trip exact tool stacks and reject cross-scope overwrites', t => {
  const { store } = fixture(t), session = store.createSession('one');
  session.messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read', args: { path: '中文.txt', flags: [1, true, null] } }] },
    { role: 'tool', content: '{"ok":true}', toolCallId: 't1' }];
  session.tokenEst = 123; session.followupDepth = 2; session.status = 'running';
  assert.deepEqual(store.saveSession(session), session);
  assert.throws(() => store.saveSession({ ...session, scopeKey: 'two' }), /does not belong/);
  assert.throws(() => store.saveSession({ ...session, followupDepth: 6 }), /follow-up depth/);
  const fetched = store.getSession(session.id)!; fetched.messages.pop();
  assert.equal(store.getSession(session.id)?.messages.length, 3);
  assert.equal(store.listSessions('one', 1)[0]?.id, session.id);
});

test('approval resolution and resume event commit together and approved tools are consumed once', t => {
  const { store } = fixture(t), session = store.createSession('one');
  const call = approval(store, session);
  assert.equal(store.getSession(session.id)?.status, 'waiting_approval');
  assert.equal(approval(store, session).id, call.id);
  assert.equal(store.beginDeferred(call.id), false);
  const resolved = store.resolveDeferred(call.id, 'approved');
  assert.equal(resolved.call.state, 'resolved'); assert.equal(resolved.event.sessionId, session.id);
  assert.deepEqual(resolved.event.payload, { deferredId: call.id, decision: 'approved' });
  assert.throws(() => store.resolveDeferred(call.id, 'rejected'), /already been consumed/);
  assert.equal(store.beginDeferred(call.id), true); assert.equal(store.beginDeferred(call.id), false);
  store.finishDeferred(call.id); store.finishDeferred(call.id);
  assert.equal(store.getDeferred(call.id)?.state, 'executed');
  assert.equal(store.listEvents('one').length, 1);
  assert.equal(store.listDeferred('two').length, 0);

  const collision = approval(store, session, 'tool-collision');
  store.enqueueEvent({ scopeKey: 'two', source: 'approval', dedupeKey: collision.id, payload: {} });
  assert.throws(() => store.resolveDeferred(collision.id, 'approved'), /Conflicting/);
  assert.equal(store.getDeferred(collision.id)?.decision, null);
  assert.equal(store.getDeferred(collision.id)?.state, 'pending');
});

test('approval invalidation consumes only resolved approvals once and commits with session settlement', t => {
  const { store } = fixture(t), session = store.createSession('one');
  session.messages = [{ role: 'assistant', content: '', toolCalls: [{ id: 'invalidated', name: 'git', args: { args: ['push'] } }] }];
  store.saveSession(session);
  const call = approval(store, session, 'invalidated');
  assert.equal(store.invalidateDeferred(call.id), false);
  store.resolveDeferred(call.id, 'approved');
  const frozen = store.getSession(session.id)!;
  const settled: RuntimeSession = { ...frozen, status: 'idle', messages: [...frozen.messages,
    { role: 'tool', toolCallId: call.toolUseId, content: '{"isError":true,"error":{"code":"runtime_error"}}' }] };
  assert.throws(() => store.transaction(() => {
    assert.equal(store.invalidateDeferred(call.id), true);
    store.saveSession(settled);
    throw new Error('Settlement interrupted');
  }), /Settlement interrupted/);
  assert.equal(store.getDeferred(call.id)?.state, 'resolved');
  assert.deepEqual(store.getSession(session.id), frozen);
  store.transaction(() => {
    assert.equal(store.invalidateDeferred(call.id), true);
    store.saveSession(settled);
  });
  assert.equal(store.invalidateDeferred(call.id), false);
  assert.equal(store.getDeferred(call.id)?.state, 'executed');
  assert.deepEqual(store.getSession(session.id), settled);
  assert.equal(store.beginDeferred(call.id), false);
  assert.throws(() => store.resolveDeferred(call.id, 'approved'), /consumed/);
  assert.equal(store.expireDeferred(call.expiresAt + 1), 0);

  for (const state of ['pending', 'rejected', 'executing', 'expired'] as const) {
    const guarded = approval(store, store.createSession('one'), state);
    if (state === 'rejected') store.resolveDeferred(guarded.id, 'rejected');
    if (state === 'executing') { store.resolveDeferred(guarded.id, 'approved'); store.beginDeferred(guarded.id); }
    if (state === 'expired') assert.throws(() => store.resolveDeferred(guarded.id, 'approved', guarded.expiresAt), /expired/);
    const before = store.getDeferred(guarded.id);
    assert.equal(store.invalidateDeferred(guarded.id), false);
    assert.deepEqual(store.getDeferred(guarded.id), before);
  }
});

test('approval expiry persists even when resolve rejects and enqueues exactly one frozen-stack settlement', t => {
  const { store } = fixture(t), session = store.createSession('one'), now = Date.now();
  const call = approval(store, session, 'expired', now + 10);
  assert.throws(() => store.resolveDeferred(call.id, 'approved', now + 10), /expired/);
  assert.equal(store.getDeferred(call.id)?.state, 'expired');
  assert.equal(store.beginDeferred(call.id, now + 20), false);
  assert.equal(store.expireDeferred(now + 20), 0);
  const events = store.listEvents('one');
  assert.equal(events.length, 1); assert.equal(events[0]?.sessionId, session.id);
  assert.deepEqual(events[0]?.payload, { deferredId: call.id, decision: 'rejected' });
  assert.throws(() => approval(store, session, 'long', Date.now() + 13 * 3600000), /expiry/);
  const rejected = approval(store, session, 'rejected'); store.resolveDeferred(rejected.id, 'rejected');
  assert.equal(store.beginDeferred(rejected.id), false); store.finishDeferred(rejected.id);
  assert.equal(store.getDeferred(rejected.id)?.state, 'executed');
});

test('restart fails uncertain events and settles exact interrupted tools without replaying pending approvals', t => {
  const { store } = fixture(t), running = store.createSession('one'), waiting = store.createSession('two');
  running.messages = [{ role: 'assistant', content: '', toolCalls: [{ id: 'risky', name: 'push', args: {} }, { id: 'answered', name: 'read', args: {} }] },
    { role: 'tool', toolCallId: 'answered', content: 'known result' }];
  const executing = approval(store, running, 'risky'); const event = store.resolveDeferred(executing.id, 'approved').event; assert.equal(store.beginDeferred(executing.id), true);
  running.status = 'running'; store.saveSession(running);
  waiting.messages = [{ role: 'assistant', content: '', toolCalls: [{ id: 'waiting', name: 'push', args: {} }] }];
  store.saveSession(waiting); const pending = approval(store, waiting, 'waiting');
  waiting.status = 'running'; store.saveSession(waiting);
  store.claimNextPendingEvent('one'); store.bindEventSession(event.id, running.id);
  const sentUnknown = store.enqueueOutbox({ scopeKey: 'one', sessionId: running.id, channel: 'dashboard', kind: 'alert', dedupeKey: null, payload: {} }).item;
  store.updateOutbox({ ...sentUnknown, status: 'sending' });
  assert.equal(store.recoverInterrupted(), 1); assert.equal(store.recoverInterrupted(), 0);
  assert.equal(store.getEvent(event.id)?.status, 'failed'); assert.match(store.getEvent(event.id)?.error ?? '', /uncertain/);
  assert.equal(store.getSession(running.id)?.status, 'idle'); assert.equal(store.getDeferred(executing.id)?.state, 'expired');
  const messages = store.getSession(running.id)!.messages;
  assert.equal(messages.length, 3); assert.equal(messages[2]?.toolCallId, 'risky'); assert.match(messages[2]!.content, /outcome_unknown/);
  assert.equal(store.getSession(waiting.id)?.status, 'waiting_approval'); assert.equal(store.getSession(waiting.id)?.messages.length, 1);
  assert.equal(store.getDeferred(pending.id)?.state, 'pending');
  assert.equal(store.getOutbox(sentUnknown.id)?.status, 'queued'); assert.equal(store.getOutbox(sentUnknown.id)?.retryCount, 1);
  assert.match(store.getOutbox(sentUnknown.id)?.error ?? '', /uncertain/);
});

test('SQLite persistence survives a real reopen, including session binding, timers, usage and inbox dedupe', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-runtime-store-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let db = new DatabaseSync(filename), store = new RuntimeStore(db);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  store.upsertScope(binding()); const session = store.createSession('one');
  session.messages = [{ role: 'assistant', content: '', toolCalls: [{ id: 'durable-call', name: 'git', args: { args: ['push'] } }] }];
  store.saveSession(session); const deferred = approval(store, session, 'durable-call');
  const timer = store.putTimer({ id: 'durable-timer', scopeKey: 'one', kind: 'schedule', cronExpr: null, intervalSec: 60,
    sessionId: null, precheck: { executable: 'git', args: ['rev-parse', 'HEAD'] }, lastHash: 'a'.repeat(64), nextRunAt: 1000,
    prompt: 'check status', enabled: true, followupDepth: 0 });
  const event = store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'persisted', sessionId: session.id, payload: { text: 'durable' } }).event;
  store.addUsage('one', 12, 100); store.addUsage('one', 30, 101);
  db.close(); db = new DatabaseSync(filename); store = new RuntimeStore(db);
  assert.equal(store.enqueueEvent({ scopeKey: 'one', source: 'user', dedupeKey: 'persisted', sessionId: session.id, payload: { text: 'durable' } }).inserted, false);
  assert.equal(store.getEvent(event.id)?.sessionId, session.id);
  assert.deepEqual(store.getTimer(timer.id), timer);
  assert.equal(store.getSession(session.id)?.messages[0]?.toolCalls?.[0]?.id, 'durable-call');
  assert.equal(store.getDeferred(deferred.id)?.state, 'pending');
  assert.equal(store.usage('one', 3599999), 42); assert.equal(store.usage('one', 3600000), 0);
  assert.throws(() => store.addUsage('one', -1), /token usage/);
  assert.equal(store.listScopes().length, 1);
});

test('runtime config defaults disabled and secret values never serialize into API objects', () => {
  const defaults = loadRuntimeConfig({}, '/tmp/homeagent/server.sqlite');
  assert.equal(defaults.enabled, false); assert.equal(defaults.provider, 'disabled');
  assert.deepEqual(defaults.limits, defaultRuntimeLimits);
  assert.equal(defaults.memoryDir, path.resolve('/tmp/homeagent/memory'));
  const config = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true', HOMEAGENT_LLM_PROVIDER: 'openai', HOMEAGENT_LLM_MODEL: 'configured-model',
    HOMEAGENT_LLM_API_KEY: 'key-do-not-serialize', HOMEAGENT_WEBHOOK_SECRET: 's'.repeat(32), HOMEAGENT_WECOM_WEBHOOK: 'https://example.com/hook?key=secret',
    HOMEAGENT_TELEGRAM_TOKEN: '123:private_token', HOMEAGENT_TELEGRAM_CHAT_ID: '-123', HOMEAGENT_MAX_TURNS_PER_RUN: '8' });
  assert.equal(config.apiKey, 'key-do-not-serialize'); assert.equal(config.telegramToken, '123:private_token');
  assert.equal(config.limits.maxTurnsPerRun, 8);
  for (const serialized of [JSON.stringify(config), JSON.stringify({ ...config })]) {
    assert.doesNotMatch(serialized, /key-do-not-serialize|private_token|key=secret|ssssssss/);
  }
  assert.equal(loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: '1', HOMEAGENT_LLM_PROVIDER: 'disabled' }).enabled, true);
  assert.equal(loadRuntimeConfig({ HOMEAGENT_LLM_PROVIDER: 'anthropic' }).provider, 'anthropic');
  assert.equal(loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: '1', HOMEAGENT_LLM_PROVIDER: 'cli' }).provider, 'cli');
  assert.equal(loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: '1', HOMEAGENT_LLM_PROVIDER: 'openai', HOMEAGENT_LLM_MODEL: 'local', HOMEAGENT_LLM_BASE_URL: 'http://localhost:8080/v1' }).apiKey, undefined);
});

test('runtime config rejects ambiguous enablement, unsafe URLs, missing active credentials and unbounded limits', () => {
  const invalid: Record<string, string>[] = [
    { HOMEAGENT_MAX_CONCURRENT_RUNS: '49' }, { HOMEAGENT_MAX_CONCURRENT_RUNS_PER_DEVICE: '17' },
    { HOMEAGENT_MAX_CONCURRENT_RUNS_PER_DEVICE: '0' },
    { HOMEAGENT_RUNTIME_ENABLED: 'yes' }, { HOMEAGENT_LLM_PROVIDER: 'unknown' },
    { HOMEAGENT_EXECUTION_MODE: 'legacy', HOMEAGENT_RUNTIME_ENABLED: 'true', HOMEAGENT_LLM_PROVIDER: 'anthropic', HOMEAGENT_LLM_MODEL: 'model' },
    { HOMEAGENT_EXECUTION_MODE: 'legacy', HOMEAGENT_RUNTIME_ENABLED: 'true', HOMEAGENT_LLM_PROVIDER: 'openai', HOMEAGENT_LLM_API_KEY: 'secret' },
    { HOMEAGENT_LLM_BASE_URL: 'http://public.example/v1' }, { HOMEAGENT_LLM_BASE_URL: 'https://user:secret@example.com/v1' },
    { HOMEAGENT_LLM_BASE_URL: 'https://example.com/v1?key=secret' }, { HOMEAGENT_TELEGRAM_TOKEN: '123:abc' },
    { HOMEAGENT_WEBHOOK_SECRET: 'too-short' }, { HOMEAGENT_MAX_TURNS_PER_RUN: '21' }, { HOMEAGENT_MAX_FOLLOWUPS_CHAIN: '6' },
    { HOMEAGENT_HOURLY_SCOPE_TOKEN_CAP: '250001' }, { HOMEAGENT_DEFERRED_APPROVAL_TTL_MS: String(13 * 3600000) },
    { HOMEAGENT_MEMORY_INDEX_LINES: '201' }, { HOMEAGENT_MEMORY_INDEX_BYTES: '25601' }, { HOMEAGENT_RUN_TIMEOUT_MS: 'Infinity' },
    { HOMEAGENT_DREAMING_HOUR: '24' }, { HOMEAGENT_MAX_TURNS_PER_RUN: '2.5' },
  ];
  for (const env of invalid) assert.throws(() => loadRuntimeConfig(env), Error, Object.keys(env).join(','));
});

test('short approval TTL releases its hot waiter at expiry and cannot subsequently allow the command', async t => {
  const { store } = fixture(t);
  const gate = new ApprovalGate(store, { hotWaitMs: 45000, ttlMs: 100 }); t.after(() => gate.close());
  const { waiting, call } = localApproval(store, gate);
  const result = await Promise.race([waiting, new Promise<'still-waiting'>(resolve => setTimeout(() => resolve('still-waiting'), 500))]);
  assert.deepEqual(result, { decision: 'defer', approvalId: call.id });
  assert.throws(() => gate.resolve(call.id, 'approved'), /expired/);
  assert.equal(store.getDeferred(call.id)?.state, 'expired');
  assert.equal(store.listEvents().some(value => value.source === 'approval' && value.payload.decision === 'approved'), false);
});

for (const ttlDeadline of [true, false]) test(`an early approval timer waits for its ${ttlDeadline ? 'TTL' : 'hot-wait'} deadline`, async t => {
  const { store } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1_900_000_000_000; t.mock.method(Date, 'now', () => now);
  const gate = new ApprovalGate(store, { hotWaitMs: ttlDeadline ? 45000 : 100, ttlMs: ttlDeadline ? 100 : 1000 });
  t.after(() => { gate.close(); t.mock.timers.reset(); });
  const { waiting, call } = localApproval(store, gate);
  let settled = false; void waiting.then(() => { settled = true; });
  now += 99;
  t.mock.timers.tick(100);
  await new Promise<void>(resolve => queueMicrotask(resolve));
  assert.equal(settled, false, 'an elapsed timer must recheck the absolute deadline before releasing its waiter');
  assert.equal(store.getDeferred(call.id)?.state, 'pending');
  assert.equal(store.listEvents().some(value => value.source === 'approval'), false);
  now += 1;
  t.mock.timers.tick(1);
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  if (ttlDeadline) {
    assert.throws(() => gate.resolve(call.id, 'approved'), /expired/);
    assert.equal(store.getDeferred(call.id)?.state, 'expired');
    assert.equal(store.listEvents().some(value => value.source === 'approval' && value.payload.decision === 'approved'), false);
  } else {
    assert.ok(gate.resolve(call.id, 'approved').event, 'an unexpired approval after hot-wait must take the durable cold path');
    assert.equal(store.getDeferred(call.id)?.state, 'resolved');
  }
});

test('late hot resolutions use the durable cold path even if the timeout callback has not run', async t => {
  const { store } = fixture(t);
  let now = 1_900_000_000_000; t.mock.method(Date, 'now', () => now);
  const gate = new ApprovalGate(store, { hotWaitMs: 45000 }); t.after(() => gate.close());
  const { waiting, call } = localApproval(store, gate);
  now += 45000;
  const resolved = gate.resolve(call.id, 'approved');
  assert.ok(resolved.event, 'a delayed timeout cannot extend the hot authorization window');
  assert.deepEqual(await waiting, { decision: 'defer', approvalId: call.id });
  assert.equal(store.getDeferred(call.id)?.state, 'resolved');
  assert.throws(() => new ApprovalGate(store, { hotWaitMs: 45001 }), /hot-wait/);
});

test('hot approvals are consumed before returning allow and crashes never recreate a pending approval', async t => {
  const { store } = fixture(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 }); t.after(() => gate.close());
  const { session, event, waiting, call } = localApproval(store, gate);
  assert.equal(store.claimNextPendingEvent('one')?.id, event.id);
  gate.resolve(call.id, 'approved');
  assert.deepEqual(await waiting, { decision: 'allow', approvalId: call.id });
  assert.equal(store.getDeferred(call.id)?.state, 'executing');
  gate.close(); assert.equal(store.recoverInterrupted(), 1); assert.equal(store.recoverInterrupted(), 0);
  assert.equal(store.getDeferred(call.id)?.state, 'expired');
  assert.equal(store.getSession(session.id)?.status, 'idle');
  assert.equal(store.expireDeferred(call.expiresAt + 1), 0);
  assert.equal(store.listEvents('one').filter(value => value.source === 'approval').length, 0);
});

test('completed hot approvals settle with their origin and never generate a phantom expiry wake', async t => {
  const { store } = fixture(t), gate = new ApprovalGate(store, { hotWaitMs: 1000 }); t.after(() => gate.close());
  for (const decision of ['approved', 'rejected'] as const) {
    const { session, event, waiting, call } = localApproval(store, gate, decision);
    store.claimNextPendingEvent('one'); gate.resolve(call.id, decision); await waiting;
    store.saveSession({ ...store.getSession(session.id)!, status: 'idle' });
    store.markEvent(event.id, 'done');
    assert.equal(store.getDeferred(call.id)?.state, 'executed');
    assert.equal(store.expireDeferred(call.expiresAt + 1), 0);
  }
  assert.equal(store.listEvents('one').filter(value => value.source === 'approval').length, 0);
});

test('cold resume accepts only its canonical persisted event and claims its token in one transaction', async t => {
  const { store, db } = fixture(t), gate = new ApprovalGate(store, { hotWaitMs: 0 }); t.after(() => gate.close());
  const { call, waiting } = localApproval(store, gate); await waiting;
  const resolved = gate.resolve(call.id, 'approved'); assert.ok(resolved.event);
  const forged = store.enqueueEvent({ scopeKey: 'one', sessionId: call.sessionId, source: 'approval', dedupeKey: 'forged-resume',
    payload: { deferredId: call.id, decision: 'approved' } }).event;
  assert.equal(gate.claimResume(forged), undefined);
  assert.equal(gate.claimResume({ ...resolved.event, payload: { ...resolved.event.payload, harness: 'claude' } }), undefined);
  const begin = store.beginDeferred.bind(store);
  t.mock.method(store, 'beginDeferred', (id: string, now?: number) => {
    assert.equal(db.isTransaction, true, 'routing validation and token consumption share one write transaction');
    return begin(id, now);
  });
  const failure = t.mock.method(store, 'beginDeferred', (id: string, now?: number) => {
    assert.equal(begin(id, now), true); throw new Error('Interrupted after token claim');
  });
  assert.throws(() => gate.claimResume(resolved.event!), /Interrupted after token claim/);
  assert.equal(store.getDeferred(call.id)?.state, 'resolved', 'an interrupted claim transaction cannot silently consume the token');
  failure.mock.restore();
  assert.deepEqual(gate.claimResume(resolved.event), { cmdDigest: call.preview.cmdDigest, expiresAt: call.expiresAt });
  assert.equal(new ApprovalGate(store).claimResume(resolved.event), undefined);
});

test('restart keeps queued cold resumes claimable and invalidates interrupted unclaimed resumes', async t => {
  const { store } = fixture(t), gate = new ApprovalGate(store, { hotWaitMs: 0 }); t.after(() => gate.close());
  const { call, waiting, event, session } = localApproval(store, gate); await waiting;
  store.markEvent(event.id, 'done');
  const resolved = gate.resolve(call.id, 'approved'); assert.ok(resolved.event);
  store.recoverInterrupted();
  assert.equal(store.getDeferred(call.id)?.state, 'resolved', 'queued recovery has not dispatched a token');
  assert.equal(store.claimNextPendingEvent('one')?.id, resolved.event.id);
  store.recoverInterrupted(); store.recoverInterrupted();
  assert.equal(store.getEvent(resolved.event.id)?.status, 'failed');
  assert.equal(store.getDeferred(call.id)?.state, 'expired');
  assert.equal(store.getSession(session.id)?.status, 'idle');
  assert.equal(gate.claimResume(resolved.event), undefined);
});

test('deferred idempotency cannot reuse the same tool ID with a different reviewed execution context', t => {
  const { store } = fixture(t), session = store.createSession('one');
  const call = approval(store, session);
  assert.throws(() => store.createDeferred({ scopeKey: 'one', sessionId: session.id, toolUseId: call.toolUseId,
    toolName: call.toolName, toolArgs: call.toolArgs, riskReason: call.riskReason,
    preview: { hash: 'different-worktree-or-review' }, expiresAt: call.expiresAt }), /Conflicting/);
  assert.deepEqual(store.getDeferred(call.id)?.preview, call.preview);
});

test('restart settles historical hot decisions that were left resolved without a resume event', async t => {
  const { store, db } = fixture(t), gate = new ApprovalGate(store, { hotWaitMs: 0 }); t.after(() => gate.close());
  for (const decision of ['approved', 'rejected'] as const) {
    const { waiting, call, event, session } = localApproval(store, gate, `legacy-${decision}`); await waiting;
    store.markEvent(event.id, 'done');
    db.prepare("UPDATE runtime_deferred_calls SET state='resolved',decision=? WHERE id=?").run(decision, call.id);
    assert.equal(store.recoverInterrupted(), 0); assert.equal(store.recoverInterrupted(), 0);
    assert.equal(store.getDeferred(call.id)?.state, decision === 'approved' ? 'expired' : 'executed');
    assert.equal(store.getSession(session.id)?.status, 'idle');
    assert.equal(store.expireDeferred(call.expiresAt + 1), 0);
  }
  assert.equal(store.listEvents('one').some(value => value.source === 'approval'), false);
});
