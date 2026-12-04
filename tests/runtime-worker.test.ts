import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ScopeWorker, runtimeToolDefinitions, type ScopeWorkerOptions } from '../src/runtime/scope-worker.js';
import { RuntimeStore } from '../src/runtime/store.js';
import { TimerService } from '../src/runtime/timers.js';
import type { MemoryStore } from '../src/runtime/memory-store.js';
import type { DriverRequest, DriverResponse, RuntimeLimits, RuntimeMessage, ScopeBinding, ToolCall } from '../src/runtime/types.js';

const limits: RuntimeLimits = { maxTurnsPerRun: 16, maxFollowupsChain: 5, hourlyScopeTokenCap: 250000, deferredApprovalTtlMs: 4 * 3600000,
  memoryIndexLines: 200, memoryIndexBytes: 25 * 1024, compactAtTokens: 68000, runTimeoutMs: 2000 };
const response = (toolCalls: ToolCall[] = [], content = '', tokens = 2): DriverResponse => ({ content, toolCalls, usage: { inputTokens: tokens - 1, outputTokens: 1 } });
const call = (id: string, name = 'read_file', args: Record<string, unknown> = { path: 'file.ts' }): ToolCall => ({ id, name, args });
const binding = (scopeKey = 'one'): ScopeBinding => ({ scopeKey, deviceId: `device-${scopeKey}`, projectId: `project-${scopeKey}`, enabled: true,
  allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: Date.now(), updatedAt: Date.now() });

function fixture(t: TestContext, generate: (request: DriverRequest) => Promise<DriverResponse>, overrides: Partial<ScopeWorkerOptions> = {}, filename = ':memory:') {
  const db = new DatabaseSync(filename), store = new RuntimeStore(db);
  store.upsertScope(binding());
  const writes: Array<{ scope: string; path: string; content: string }> = [];
  const archives: RuntimeMessage[][] = [];
  const prefixes: Array<{ scope: string; alerts?: string }> = [];
  const memory = {
    read: async (_scope: string, _path = 'MEMORY.md') => 'saved memory',
    write: async (scope: string, path: string, content: string) => { writes.push({ scope, path, content }); },
    prefix: async (scope: string, alerts?: string) => { prefixes.push({ scope, alerts }); return `MEMORY:${scope}\n${alerts ?? ''}`; },
    archiveAndCompact: async (_scope: string, session: { messages: RuntimeMessage[] }) => { archives.push(structuredClone(session.messages)); return session.messages.slice(-1); },
  } as unknown as MemoryStore;
  const executed: ToolCall[] = [];
  const requests: DriverRequest[] = [];
  const worker = new ScopeWorker({ store, memory, limits, tools: ['read_file', 'edit_files', 'run_shell', 'git_push'].map(name => ({ name, description: name, inputSchema: { type: 'object' } })),
    driver: { generate: async request => { requests.push(structuredClone({ ...request, signal: undefined })); return generate(request); } },
    executeTool: async (_scope, tool) => { executed.push(structuredClone(tool)); return { ok: true }; },
    previewTool: async () => ({ rootHash: 'root-one', permissionsRevision: 1, git: { head: 'a'.repeat(40), branch: 'feature', indexTree: 'd'.repeat(40), approvalRemote: 'origin', approvalRemoteUrlSha256: 'c'.repeat(64) }, files: { 'file.ts': { sha256: 'b'.repeat(64) } } }),
    ...overrides });
  const enqueue = (options: { scope?: string; source?: string; sessionId?: string | null; payload?: Record<string, unknown> } = {}) => store.enqueueEvent({
    scopeKey: options.scope ?? 'one', source: options.source ?? 'user', sessionId: options.sessionId ?? null, dedupeKey: randomUUID(), payload: options.payload ?? { text: 'inspect' },
  }).event;
  t.after(async () => { await worker.close(); db.close(); });
  return { db, store, worker, enqueue, executed, requests, writes, archives, prefixes, memory };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) { if (predicate()) return; await new Promise<void>(resolve => setImmediate(resolve)); }
  assert.fail('Expected asynchronous state was not reached');
}
const errorFor = (messages: RuntimeMessage[], id: string) => JSON.parse(messages.find(message => message.toolCallId === id)!.content).error.code;

test('scope workers serialize each scope, run scopes concurrently, persist before awaits and never lose a wake', async t => {
  const gates = new Map<string, () => void>();
  const perScope = new Map<string, number>();
  const active = new Map<string, number>();
  let simultaneous = 0, maximum = 0;
  const f = fixture(t, async request => {
    const key = request.scopeKey!;
    assert.ok(request.sessionId);
    const running = f.store.listEvents(key).find(event => event.status === 'running');
    assert.equal(running?.sessionId, request.sessionId);
    assert.equal(f.store.getSession(request.sessionId!)?.status, 'running');
    active.set(key, (active.get(key) ?? 0) + 1); assert.equal(active.get(key), 1);
    simultaneous++; maximum = Math.max(maximum, simultaneous);
    const count = (perScope.get(key) ?? 0) + 1; perScope.set(key, count);
    if (count === 1) await new Promise<void>(resolve => gates.set(key, resolve));
    if (key === 'one' && count === 2) { f.enqueue(); void f.worker.wake('one'); }
    simultaneous--; active.set(key, 0);
    return response([], 'routine success');
  });
  f.store.upsertScope(binding('two'));
  f.enqueue(); f.enqueue(); f.enqueue({ scope: 'two' });
  const one = f.worker.wake('one'), sameOne = f.worker.wake('one'), two = f.worker.wake('two');
  assert.equal(one, sameOne);
  await until(() => gates.size === 2);
  assert.equal(maximum, 2);
  assert.deepEqual(new Set(f.worker.activeScopeKeys()), new Set(['one', 'two']));
  gates.get('one')!(); gates.get('two')!();
  await Promise.all([one, two]);
  assert.equal(perScope.get('one'), 3);
  assert.ok(f.store.listEvents().every(event => event.status === 'done'));
  assert.equal(f.store.listOutbox().length, 0);
  assert.deepEqual(f.worker.activeScopeKeys(), []);
});

test('full tool batches freeze one exact approval, settle skipped calls, isolate other sessions and resume once', async t => {
  const f = fixture(t, async request => {
    if (!request.messages.some(message => message.role === 'assistant')) return response([
      call('before'), call('pending-exact', 'git_push', { remote: 'origin', branch: 'main' }), call('after'),
    ], 'checking then pushing');
    return response([], 'finished silently');
  });
  const first = f.enqueue(); await f.worker.wake('one');
  const session = f.store.getSession(f.store.getEvent(first.id)!.sessionId!)!;
  assert.equal(session.status, 'waiting_approval');
  assert.equal(session.messages.find(message => message.role === 'assistant')!.toolCalls!.length, 3);
  assert.equal(errorFor(session.messages, 'after'), 'batch_waiting_approval');
  assert.equal(session.messages.some(message => message.toolCallId === 'pending-exact'), false);
  assert.deepEqual(f.executed.map(tool => tool.id), ['before']);
  const deferred = f.store.listDeferred()[0]!;
  assert.equal(deferred.toolUseId, 'pending-exact');
  assert.deepEqual(deferred.toolArgs, { remote: 'origin', branch: 'main', deviceId: 'device-one', projectId: 'project-one' });
  assert.equal(f.store.listOutbox().filter(item => item.kind === 'approval_card').length, 1);

  const reply = f.enqueue({ sessionId: session.id });
  const followup = f.enqueue({ source: 'timer', sessionId: session.id, payload: { kind: 'follow_up', followupDepth: 1, text: 'later' } });
  await f.worker.wake('one');
  assert.equal(f.store.getEvent(reply.id)!.status, 'failed');
  assert.equal(f.store.getEvent(followup.id)!.status, 'failed');
  assert.deepEqual(f.store.getSession(session.id)!.messages, session.messages);
  assert.equal(f.requests.length, 1);
});

test('approval freeze exposes the deferred call, complete skipped batch and card together and survives reopening', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-approval-freeze-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const f = fixture(t, async () => response([call('before'), call('pending', 'git_push', { branch: 'main' }), call('skipped')]), {}, filename);
  let observerDb = new DatabaseSync(filename), observer = new RuntimeStore(observerDb);
  t.after(() => { observerDb.close(); rmSync(directory, { recursive: true, force: true }); });
  const boundaries: string[] = [];
  const assertUncommitted = (boundary: string): void => {
    boundaries.push(boundary);
    const saved = observer.listSessions()[0]!;
    assert.equal(saved.status, 'running');
    assert.deepEqual(saved.messages.find(message => message.role === 'assistant')!.toolCalls!.map(tool => tool.id), ['before', 'pending', 'skipped']);
    assert.equal(saved.messages.some(message => message.toolCallId === 'skipped'), false);
    assert.equal(observer.listDeferred().length, 0);
    assert.equal(observer.listOutbox().length, 0);
  };
  const createDeferred = f.store.createDeferred.bind(f.store), saveSession = f.store.saveSession.bind(f.store), enqueueOutbox = f.store.enqueueOutbox.bind(f.store);
  f.store.createDeferred = input => { const deferred = createDeferred(input); assertUncommitted('deferred'); return deferred; };
  f.store.saveSession = session => {
    const saved = saveSession(session);
    if (session.status === 'waiting_approval') assertUncommitted('session');
    return saved;
  };
  f.store.enqueueOutbox = (input, now) => { const queued = enqueueOutbox(input, now); assertUncommitted('card'); return queued; };
  const event = f.enqueue(); await f.worker.wake('one');
  assert.equal(f.store.getEvent(event.id)!.status, 'done');
  assert.deepEqual(boundaries, ['deferred', 'session', 'card']);
  observerDb.close(); observerDb = new DatabaseSync(filename); observer = new RuntimeStore(observerDb);
  assert.equal(observer.recoverInterrupted(), 0);
  const deferred = observer.listDeferred()[0]!, session = observer.getSession(deferred.sessionId)!;
  assert.equal(session.status, 'waiting_approval');
  assert.equal(deferred.state, 'pending');
  assert.equal(session.messages.some(message => message.toolCallId === 'pending'), false);
  assert.equal(errorFor(session.messages, 'skipped'), 'batch_waiting_approval');
  assert.equal(session.messages.filter(message => message.toolCallId === 'before').length, 1);
  assert.equal(observer.listOutbox()[0]!.payload.deferredId, deferred.id);
  assert.deepEqual(f.executed.map(tool => tool.id), ['before']);
});

test('failed approval freeze rolls back every deferred, waiting-session and outbox write', async t => {
  for (const boundary of ['deferred', 'session', 'card'] as const) {
    await t.test(boundary, async t => {
      const f = fixture(t, async () => response([call('before'), call('pending', 'git_push', { branch: 'main' }), call('skipped')]));
      const crash = (): never => { throw new Error(`Persistence failed after ${boundary}`); };
      if (boundary === 'deferred') {
        const create = f.store.createDeferred.bind(f.store);
        f.store.createDeferred = input => { create(input); return crash(); };
      } else if (boundary === 'session') {
        const save = f.store.saveSession.bind(f.store);
        f.store.saveSession = session => { const saved = save(session); if (session.status === 'waiting_approval') crash(); return saved; };
      } else {
        const enqueue = f.store.enqueueOutbox.bind(f.store);
        f.store.enqueueOutbox = (input, now) => { enqueue(input, now); return crash(); };
      }
      const event = f.enqueue(); await f.worker.wake('one');
      assert.equal(f.store.getEvent(event.id)!.status, 'failed');
      const session = f.store.getSession(f.store.getEvent(event.id)!.sessionId!)!;
      assert.equal(session.status, 'idle');
      assert.equal(errorFor(session.messages, 'pending'), 'runtime_error');
      for (const id of ['before', 'pending', 'skipped']) assert.equal(session.messages.filter(message => message.toolCallId === id).length, 1);
      assert.equal(f.store.listDeferred().length, 0);
      assert.equal(f.store.listOutbox().length, 0);
      assert.deepEqual(f.executed.map(tool => tool.id), ['before']);
      assert.equal(f.requests.length, 1);
      assert.equal(f.store.recoverInterrupted(), 0);
      assert.deepEqual(f.store.getSession(session.id), session);
    });
  }
});

test('wake during the drain-settlement microtask gap immediately starts a fresh drain', async t => {
  const f = fixture(t, async () => response());
  const claim = f.store.claimNextPendingEvent.bind(f.store);
  let scheduled = false;
  f.store.claimNextPendingEvent = (scope, now) => {
    const event = claim(scope, now);
    if (!event && !scheduled) {
      scheduled = true;
      queueMicrotask(() => { f.enqueue(); void f.worker.wake('one'); });
    }
    return event;
  };
  f.enqueue(); await f.worker.wake('one');
  await until(() => f.requests.length === 2 && f.worker.activeScopeKeys().length === 0);
  assert.equal(f.store.listEvents().length, 2);
  assert.ok(f.store.listEvents().every(event => event.status === 'done'));
});

test('approved calls resume exact arguments after a fresh preview and remain silent; independent webhooks start fresh sessions', async t => {
  let firstSession: string | undefined;
  const f = fixture(t, async request => {
    firstSession ??= request.sessionId;
    if (request.sessionId === firstSession && !request.messages.some(message => message.role === 'assistant')) return response([call('exact', 'git_push', { branch: 'main', remote: 'origin' }), call('skipped')]);
    return response([], 'all done');
  });
  const first = f.enqueue(); await f.worker.wake('one');
  const deferred = f.store.listDeferred()[0]!;
  const frozen = f.store.getSession(firstSession!)!;
  const other = f.enqueue({ source: 'webhook:github' }); await f.worker.wake('one');
  assert.notEqual(f.store.getEvent(other.id)!.sessionId, firstSession);
  assert.deepEqual(f.store.getSession(firstSession!)!.messages, frozen.messages);
  const decision = f.store.resolveDeferred(deferred.id, 'approved'); await f.worker.wake('one');
  assert.equal(f.store.getEvent(decision.event.id)!.status, 'done');
  assert.equal(f.store.getDeferred(deferred.id)!.state, 'executed');
  assert.deepEqual(f.executed, [{ id: deferred.toolUseId, name: deferred.toolName, args: {
    ...deferred.toolArgs, expectedRemoteUrlSha256: 'c'.repeat(64), expectedHead: 'a'.repeat(40), expectedBranch: 'feature',
  } }]);
  const resumed = f.store.getSession(firstSession!)!;
  assert.equal(resumed.status, 'idle');
  assert.equal(resumed.messages.filter(message => message.toolCallId === 'exact').length, 1);
  assert.equal(errorFor(resumed.messages, 'skipped'), 'batch_waiting_approval');
  assert.equal(f.store.listOutbox().filter(item => item.kind === 'outcome').length, 0);
  assert.equal(f.store.getEvent(first.id)!.status, 'done');
  f.enqueue({ source: 'approval', sessionId: firstSession!, payload: { deferredId: deferred.id } }); await f.worker.wake('one');
  assert.equal(f.executed.length, 1);
  assert.throws(() => f.store.resolveDeferred(deferred.id, 'approved'), /consumed/);
});

test('rejection and expiry produce exact error results and consume zero additional model/Runner requests', async t => {
  for (const mode of ['rejected', 'expired'] as const) {
    await t.test(mode, async t => {
      const f = fixture(t, async () => response([call('pending', 'run_shell', { command: 'npm install' })]));
      f.enqueue(); await f.worker.wake('one');
      const pending = f.store.listDeferred()[0]!;
      if (mode === 'rejected') f.store.resolveDeferred(pending.id, 'rejected');
      else { f.db.prepare('UPDATE runtime_deferred_calls SET expires_at=? WHERE id=?').run(Date.now() - 1, pending.id); f.store.expireDeferred(); }
      await f.worker.wake('one');
      const session = f.store.getSession(pending.sessionId)!;
      assert.equal(errorFor(session.messages, 'pending'), mode === 'expired' ? 'approval_expired' : 'approval_rejected');
      assert.equal(session.status, 'idle');
      assert.equal(f.executed.length, 0);
      assert.equal(f.requests.length, 1);
      assert.equal(f.store.listEvents().every(event => event.status === 'done'), true);
    });
  }
});

test('approval refuses changed live fingerprints, permission revisions, missing previews and forged decision payloads', async t => {
  for (const mode of ['files', 'scope', 'missing', 'forged'] as const) {
    await t.test(mode, async t => {
      let head = 'old-head';
      const f = fixture(t, async () => response([call('pending', 'git_push', { branch: 'main' })]), {
        previewTool: mode === 'missing' ? undefined : async () => ({ rootHash: 'root', head, files: { 'file.ts': head } }),
      });
      f.enqueue(); await f.worker.wake('one');
      const deferred = f.store.listDeferred()[0]!;
      if (mode === 'files') head = 'new-head';
      if (mode === 'scope') f.store.upsertScope({ ...f.store.getScope('one')!, updatedAt: Date.now() + 1, allowWrites: false });
      if (mode === 'forged') f.enqueue({ source: 'approval', sessionId: deferred.sessionId, payload: { deferredId: deferred.id, decision: 'approved' } });
      else f.store.resolveDeferred(deferred.id, 'approved');
      await f.worker.wake('one');
      const session = f.store.getSession(deferred.sessionId)!;
      assert.equal(f.executed.length, 0);
      assert.equal(f.requests.length, 1);
      if (mode === 'forged') {
        assert.equal(session.status, 'waiting_approval');
        assert.equal(session.messages.some(message => message.toolCallId === 'pending'), false);
      } else {
        assert.equal(errorFor(session.messages, 'pending'), 'approval_preview_changed');
        assert.equal(session.status, 'idle');
        assert.equal(f.store.getDeferred(deferred.id)!.state, 'executed');
      }
    });
  }
});

test('approval preflight exceptions consume the decision once and persist a settled stack without dispatch', async t => {
  for (const mode of ['preview', 'budget', 'cancel', 'timeout'] as const) {
    await t.test(mode, async t => {
      let previews = 0;
      const f = fixture(t, async () => response([call('pending', 'git_push', { branch: 'main' }), call('skipped')]), {
        limits: { ...limits, runTimeoutMs: mode === 'timeout' ? 20 : limits.runTimeoutMs },
        previewTool: async () => {
          if (++previews > 1) {
            if (mode === 'preview') throw new Error('Runner preview unavailable');
            if (mode === 'cancel' || mode === 'timeout') return new Promise(() => {});
          }
          return { git: { head: 'a'.repeat(40), branch: 'feature', approvalRemote: 'origin', approvalRemoteUrlSha256: 'c'.repeat(64) } };
        },
      });
      f.enqueue(); await f.worker.wake('one');
      const deferred = f.store.listDeferred()[0]!;
      if (mode === 'budget') f.store.addUsage('one', limits.hourlyScopeTokenCap);
      const decision = f.store.resolveDeferred(deferred.id, 'approved');
      const run = f.worker.wake('one');
      if (mode === 'cancel') { await until(() => previews === 2); await f.worker.cancelScope('one'); }
      await run;
      const code = { preview: 'runtime_error', budget: 'hourly_token_cap', cancel: 'scope_cancelled', timeout: 'run_timeout' }[mode];
      const session = f.store.getSession(deferred.sessionId)!;
      assert.equal(f.store.getEvent(decision.event.id)!.status, 'failed');
      assert.equal(session.status, 'idle');
      assert.equal(errorFor(session.messages, 'pending'), code);
      assert.equal(errorFor(session.messages, 'skipped'), 'batch_waiting_approval');
      assert.equal(session.messages.filter(message => message.toolCallId === 'pending').length, 1);
      assert.equal(f.store.getDeferred(deferred.id)!.state, 'executed');
      assert.equal(f.store.getDeferred(deferred.id)!.decision, 'approved');
      assert.equal(f.store.beginDeferred(deferred.id), false);
      assert.throws(() => f.store.resolveDeferred(deferred.id, 'approved'), /consumed/);
      assert.equal(f.store.expireDeferred(deferred.expiresAt + 1), 0);
      assert.equal(f.store.recoverInterrupted(), 0);
      f.enqueue({ source: 'approval', sessionId: session.id, payload: { deferredId: deferred.id } });
      await f.worker.wake('one');
      assert.deepEqual(f.store.getSession(session.id), session);
      assert.equal(f.executed.length, 0);
      assert.equal(f.requests.length, 1);
    });
  }
});

test('hourly, cumulative tool-call, and model-turn caps persist state and deduplicate circuit-breaker alerts', async t => {
  await t.test('hourly', async t => {
    const f = fixture(t, async () => response(), { limits: { ...limits, hourlyScopeTokenCap: 10 } });
    f.store.addUsage('one', 10);
    for (let index = 0; index < 20; index++) f.enqueue();
    await f.worker.wake('one');
    assert.equal(f.requests.length, 0);
    assert.ok(f.store.listEvents().every(event => event.status === 'failed' && event.sessionId));
    assert.ok(f.store.listSessions().every(session => session.status === 'idle' && session.messages.length));
    assert.equal(f.store.listOutbox().filter(item => item.kind === 'alert').length, 1);
  });
  await t.test('tool-call batch', async t => {
    const f = fixture(t, async () => response(Array.from({ length: 25 }, (_value, index) => call(`call-${index}`))));
    const event = f.enqueue(); await f.worker.wake('one');
    const session = f.store.listSessions()[0]!;
    assert.equal(f.executed.length, 16);
    assert.equal(f.requests.length, 1);
    assert.equal(session.messages.filter(message => message.role === 'tool').length, 25);
    assert.equal(errorFor(session.messages, 'call-24'), 'tool_call_limit');
    assert.equal(f.store.getEvent(event.id)!.status, 'failed');
    assert.equal(f.store.listOutbox().filter(item => item.kind === 'alert').length, 1);
  });
  await t.test('turns', async t => {
    let index = 0;
    const f = fixture(t, async () => response([call(`call-${index++}`, 'memory_read', {})]), { limits: { ...limits, maxTurnsPerRun: 3 } });
    f.enqueue(); await f.worker.wake('one');
    assert.equal(f.requests.length, 3);
    assert.equal(f.store.listEvents()[0]!.status, 'failed');
    assert.equal(f.store.listOutbox()[0]!.payload.code, 'turn_limit');
  });
});

test('follow-ups preserve sessions and enforce five-hop depth after durable timer increments', async t => {
  let id = 0;
  const f = fixture(t, async request => request.messages.at(-1)?.role === 'tool' ? response() : response([call(`follow-${id++}`, 'set_followup', { delay_sec: 1, note: 'check later' })]));
  const event = f.enqueue(); await f.worker.wake('one');
  const sessionId = f.store.getEvent(event.id)!.sessionId!;
  assert.equal(f.store.getSession(sessionId)!.followupDepth, 1);
  for (let depth = 1; depth <= 5; depth++) {
    const timer = f.store.listTimers().find(timer => timer.enabled)!;
    assert.equal(timer.followupDepth, depth);
    const timers = new TimerService(f.store, { now: () => timer.nextRunAt });
    await timers.tick(); await timers.close();
    const fired = f.store.listEvents().find(event => event.status === 'pending')!;
    assert.equal(fired.sessionId, sessionId);
    await f.worker.wake('one');
  }
  assert.equal(f.store.listTimers().filter(timer => timer.enabled).length, 0);
  assert.equal(f.store.getSession(sessionId)!.followupDepth, 5);
  assert.equal(f.store.listEvents()[0]!.status, 'failed');
  assert.equal(f.store.listOutbox().filter(item => item.payload.code === 'followup_limit').length, 1);
});

test('only four orchestration tools exist, memory limits are enforced and notifications require explicit send_outbox', async t => {
  assert.deepEqual(runtimeToolDefinitions.map(tool => tool.name), ['set_followup', 'memory_read', 'memory_write', 'send_outbox']);
  const f = fixture(t, async request => request.messages.some(message => message.role === 'tool') ? response([], 'not a notification') : response([
    call('too-many-lines', 'memory_write', { content: 'line\n'.repeat(201) }),
    call('too-many-bytes', 'memory_write', { content: '界'.repeat(9000) }),
    call('escape-memory', 'memory_write', { path: '../elsewhere', content: 'bad' }),
    call('good-memory', 'memory_write', { content: 'small index' }),
    call('notify', 'send_outbox', { text: 'Meaningful state change' }),
    call('duplicate-notify', 'send_outbox', { text: 'Meaningful state change' }),
  ]));
  f.enqueue(); await f.worker.wake('one');
  assert.deepEqual(f.writes, [{ scope: 'one', path: 'MEMORY.md', content: 'small index' }]);
  assert.equal(f.store.listOutbox().filter(item => item.kind === 'outcome').length, 1);
  assert.equal(f.executed.length, 0);
  const session = f.store.listSessions()[0]!;
  assert.equal(session.messages.filter(message => message.role === 'tool').length, 6);
  assert.equal(errorFor(session.messages, 'too-many-lines'), 'tool_failed');
  assert.equal(errorFor(session.messages, 'too-many-bytes'), 'tool_failed');
  assert.equal(errorFor(session.messages, 'escape-memory'), 'tool_denied');
});

test('nightly dreaming has a hard memory-only catalog and cannot invoke Runner, send notifications or schedule itself', async t => {
  const f = fixture(t, async request => request.messages.some(message => message.role === 'tool') ? response() : response([
    call('runner'), call('write-memory', 'memory_write', { content: 'consolidated notes' }),
    call('notify', 'send_outbox', { text: 'spam' }), call('follow', 'set_followup', { delay_sec: 1, note: 'loop' }),
  ]));
  f.enqueue({ source: 'timer', payload: { kind: 'dreaming', text: 'consolidate memories' } }); await f.worker.wake('one');
  for (const request of f.requests) assert.deepEqual(request.tools.map(tool => tool.name), ['memory_read', 'memory_write']);
  assert.equal(f.executed.length, 0);
  assert.equal(f.store.listOutbox().length, 0);
  assert.equal(f.store.listTimers().length, 0);
  assert.equal(f.writes.length, 1);
});

test('worker index validation counts logical LF, CRLF and CR lines and allows a final newline', async t => {
  const f = fixture(t, async request => request.messages.at(-1)?.role === 'tool' ? response() : response([
    call('lf', 'memory_write', { content: 'line\n'.repeat(200) }),
    call('crlf', 'memory_write', { content: 'line\r\n'.repeat(200) }),
    call('cr-too-long', 'memory_write', { content: 'line\r'.repeat(201) }),
    call('alias', 'memory_write', { path: './MEMORY.md', content: 'line\n'.repeat(201) }),
  ]));
  f.enqueue(); await f.worker.wake('one');
  assert.equal(f.writes.length, 2);
  const session = f.store.listSessions()[0]!;
  assert.equal(errorFor(session.messages, 'cr-too-long'), 'tool_failed');
  assert.equal(errorFor(session.messages, 'alias'), 'tool_failed');
});

test('prefix stays stable and includes recent sent alerts; archive is written before context is replaced', async t => {
  const f = fixture(t, async request => request.messages.at(-1)?.role === 'tool' ? response() : response([call('read-memory', 'memory_read', {})]), {
    limits: { ...limits, compactAtTokens: 500 },
  });
  const old = f.store.createSession('one'); old.messages = [{ role: 'user', content: 'history '.repeat(400) }]; f.store.saveSession(old);
  const recent = f.store.enqueueOutbox({ scopeKey: 'one', sessionId: null, channel: 'dashboard', kind: 'alert', dedupeKey: 'recent', payload: { text: 'recent alert' } }).item;
  f.store.updateOutbox({ ...recent, status: 'sent', sentAt: Date.now() });
  f.enqueue({ sessionId: old.id }); await f.worker.wake('one');
  assert.ok(f.archives.length >= 1);
  assert.ok(f.archives[0]![0]!.content.includes('history'));
  assert.ok(f.requests[0]!.messages.every(message => !message.content.includes('history')));
  assert.ok(f.requests[0]!.system.includes('recent alert'));
  assert.equal(f.requests[0]!.system, f.requests[1]!.system);
});

test('close and scope cancellation abort in-flight models and tools, settle stacks, and retain unclaimed events', async t => {
  await t.test('close noncooperative model', async t => {
    let signal: AbortSignal | undefined;
    const f = fixture(t, async request => { signal = request.signal; return new Promise<DriverResponse>(() => {}); });
    const event = f.enqueue(); const run = f.worker.wake('one');
    await until(() => Boolean(signal)); await f.worker.close(); await run;
    assert.equal(signal!.aborted, true);
    assert.equal(f.store.getEvent(event.id)!.status, 'failed');
    assert.equal(f.store.listSessions()[0]!.status, 'idle');
    assert.deepEqual(f.worker.activeScopeKeys(), []);
  });
  await t.test('cancel tool before permission update', async t => {
    let signal: AbortSignal | undefined;
    const f = fixture(t, async () => response([call('in-flight'), call('remaining')]), {
      executeTool: async (_scope, _call, currentSignal) => { signal = currentSignal; return new Promise(() => {}); },
    });
    const first = f.enqueue(), second = f.enqueue(); const run = f.worker.wake('one');
    await until(() => Boolean(signal));
    const cancellation = f.worker.cancelScope('one');
    const concurrentWake = f.worker.wake('one');
    await Promise.all([cancellation, concurrentWake, run]);
    assert.equal(signal!.aborted, true);
    assert.equal(f.store.getEvent(first.id)!.status, 'failed');
    assert.equal(f.store.getEvent(second.id)!.status, 'pending');
    const session = f.store.getSession(f.store.getEvent(first.id)!.sessionId!)!;
    assert.equal(errorFor(session.messages, 'in-flight'), 'scope_cancelled');
    assert.equal(errorFor(session.messages, 'remaining'), 'scope_cancelled');
    assert.equal(session.status, 'idle');
    f.store.upsertScope({ ...f.store.getScope('one')!, enabled: false });
    await f.worker.wake('one'); assert.equal(f.store.getEvent(second.id)!.status, 'pending');
  });
});

test('run timeout aborts pending calls and emits one persisted diagnostic without retries', async t => {
  let signal: AbortSignal | undefined;
  const f = fixture(t, async request => { signal = request.signal; return new Promise(() => {}); }, { limits: { ...limits, runTimeoutMs: 20 } });
  const event = f.enqueue(); await f.worker.wake('one');
  assert.equal(signal!.aborted, true);
  assert.equal(f.store.getEvent(event.id)!.status, 'failed');
  assert.match(f.store.getEvent(event.id)!.error!, /run_timeout/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.store.listOutbox().filter(item => item.payload.code === 'run_timeout').length, 1);
  assert.ok(f.store.usage('one') > 0);
});

test('permission changes during generation preserve the complete returned batch but stop further model and Runner dispatch', async t => {
  const f = fixture(t, async () => {
    f.store.upsertScope({ ...f.store.getScope('one')!, allowExecution: false, updatedAt: Date.now() + 1 });
    return response([call('first'), call('second')]);
  });
  const event = f.enqueue(); await f.worker.wake('one');
  assert.equal(f.requests.length, 1);
  assert.equal(f.executed.length, 0);
  assert.equal(f.store.getEvent(event.id)!.status, 'failed');
  const session = f.store.listSessions()[0]!;
  assert.equal(session.messages.find(message => message.role === 'assistant')!.toolCalls!.length, 2);
  assert.equal(errorFor(session.messages, 'first'), 'scope_changed');
  assert.equal(errorFor(session.messages, 'second'), 'scope_changed');
});

test('unreported model usage and failed inference are conservatively charged so they cannot bypass scope caps', async t => {
  for (const mode of ['zero', 'failed']) {
    await t.test(mode, async t => {
      const f = fixture(t, async () => {
        if (mode === 'failed') throw new Error('Upstream failed after accepting the request');
        return { content: 'no reported usage', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
      }, { limits: { ...limits, hourlyScopeTokenCap: 50 } });
      f.enqueue(); f.enqueue(); await f.worker.wake('one');
      assert.equal(f.requests.length, 1);
      assert.ok(f.store.usage('one') >= 50);
      assert.ok(f.store.listEvents().every(event => event.status === 'failed'));
      assert.equal(f.store.listOutbox().filter(item => item.payload.code === 'hourly_token_cap').length, 1);
    });
  }
});

test('zero follow-up allowance disables timers and approved dispatch counts toward the same 16-call run cap', async t => {
  await t.test('disabled follow-ups', async t => {
    const f = fixture(t, async () => response([call('follow', 'set_followup', { delay_sec: 1, note: 'later' })]), { limits: { ...limits, maxFollowupsChain: 0 } });
    f.enqueue(); await f.worker.wake('one');
    assert.equal(f.store.listTimers().length, 0);
    assert.equal(f.store.listOutbox()[0]!.payload.code, 'followup_limit');
  });
  await t.test('approved dispatch cap', async t => {
    let round = 0;
    const f = fixture(t, async () => round++ === 0 ? response([call('approved', 'git_push', { branch: 'main' })])
      : response(Array.from({ length: 20 }, (_value, index) => call(`after-${index}`))));
    f.enqueue(); await f.worker.wake('one');
    const deferred = f.store.listDeferred()[0]!;
    f.store.resolveDeferred(deferred.id, 'approved'); await f.worker.wake('one');
    assert.equal(f.executed.length, 16);
    assert.equal(f.executed[0]!.id, 'approved');
    const session = f.store.getSession(deferred.sessionId)!;
    assert.equal(session.messages.filter(message => message.role === 'tool').length, 21);
    assert.equal(errorFor(session.messages, 'after-19'), 'tool_call_limit');
  });
});

test('restart recovery never replays executing approvals and preserves matched error results', async t => {
  const f = fixture(t, async () => response([call('unsafe', 'git_push', { branch: 'main' })]));
  f.enqueue(); await f.worker.wake('one');
  const deferred = f.store.listDeferred()[0]!;
  f.store.resolveDeferred(deferred.id, 'approved');
  assert.equal(f.store.beginDeferred(deferred.id), true);
  const saved = f.store.getSession(deferred.sessionId)!; saved.status = 'running'; f.store.saveSession(saved);
  f.store.recoverInterrupted();
  await f.worker.wake('one');
  assert.equal(f.executed.length, 0);
  assert.equal(f.requests.length, 1);
  const recovered = f.store.getSession(deferred.sessionId)!;
  assert.equal(recovered.status, 'idle');
  assert.equal(recovered.messages.filter(message => message.toolCallId === 'unsafe').length, 1);
  assert.match(recovered.messages.find(message => message.toolCallId === 'unsafe')!.content, /outcome_unknown/);
});
