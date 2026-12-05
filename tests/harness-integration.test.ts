import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile, link } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import { Agent } from '../src/runner/agent.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, secret, type Device } from '../src/server/store.js';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

const exec = promisify(execFile);
const localRunTimeoutMs = process.platform === 'win32' ? 60_000 : 20_000;
type Turn = (options: HarnessTurnOptions) => Promise<{ vendorSessionId: string; finalText: string; deferred: boolean }>;
async function bridgeCall(options: HarnessTurnOptions, action: Record<string, unknown>) {
  return new Promise<{ ok: boolean; decision?: string }>((resolve, reject) => {
    const socket = connect(options.ipcPath, () => socket.write(JSON.stringify({ token: options.ipcToken, eventId: options.eventId, sessionId: options.sessionId, scopeKey: options.scopeKey, action }) + '\n'));
    let output = '';
    socket.setTimeout(10000, () => socket.destroy(new Error('Test bridge timed out')));
    socket.on('error', reject);
    socket.on('data', data => {
      output += data.toString();
      if (output.includes('\n')) { socket.end(); try { resolve(JSON.parse(output.trim())); } catch (error) { reject(error); } }
    });
  });
}
async function setup(t: TestContext, runTurn: Turn, hotWaitMs = 40) {
  const f = await fixture();
  f.config.projects[0]!.commandMode = 'unrestricted';
  f.config.projects[0]!.allowGitNetwork = true;
  f.config.projects[0]!.allowGitPush = true;
  await exec('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  await writeFile(path.join(f.root, 'seed.txt'), 'seed\n');
  await exec('git', ['add', 'seed.txt'], { cwd: f.root, windowsHide: true });
  await exec('git', ['-c', 'user.name=HomeAgent Tests', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed'], { cwd: f.root, windowsHide: true });
  const port = await freePort(), base = `http://127.0.0.1:${port}`, db = path.join(f.directory, 'server.sqlite');
  const config = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true' }, db);
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db, password: 'local-harness-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1, runtime: config }, { approvalHotWaitMs: hotWaitMs });
  const deviceId = randomUUID(), token = secret();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'Local Runner', tokenHash: hash(token), revoked: false, paused: false, projects: [], platform: '', lastSeen: 0, created: Date.now() });
  setDeviceProjects(relay.store, deviceId, f.config);
  await relay.listen(); f.config.server = base;
  const agent = new Agent(f.config, { server: base, deviceId, token }, () => {}, () => {}, undefined, {
    harnesses: ['claude', 'codex', 'pi'].map(kind => ({ kind: kind as 'claude' | 'codex' | 'pi', executablePath: process.execPath, version: 'test' })), runTurn,
  });
  t.after(async () => { await relay.close(); await agent.close(); await f.cleanup(); });
  agent.start();
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'local-harness-test-password' }) });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as { csrf: string };
  const headers = { cookie, origin: base, 'content-type': 'application/json', 'x-csrf-token': state.csrf };
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const key = `${deviceId}:workspace`;
  const scope = await post('/api/runtime/scopes', { scopeKey: key, deviceId, projectId: 'workspace', allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true });
  assert.equal(scope.status, 201, await scope.text());
  const waitForRun = async <T>(condition: () => T, stage: string) => {
    try {
      // Creating a worktree and its shared memory starts several supervised Git processes on Windows.
      // Allow for that startup time while still failing immediately if a run itself fails.
      return await waitFor(() => {
        const failed = relay.runtime.store.listEvents(key).find(event => event.status === 'failed');
        assert.ok(!failed, `CLI run failed while ${stage}: ${failed?.error ?? failed?.id}`);
        return condition();
      }, localRunTimeoutMs);
    } catch (cause) {
      const snapshot = {
        events: relay.runtime.store.listEvents(key).map(({ id, status, error }) => ({ id, status, error })),
        sessions: relay.runtime.store.listSessions(key).map(({ id, status, vendorSessionId }) => ({ id, status, vendorSessionId })),
        approvals: relay.runtime.store.listDeferred(key).map(({ id, state }) => ({ id, state })),
        activeScopes: relay.runtime.worker.activeScopeKeys(),
      };
      throw new Error(`Failed while ${stage}: ${JSON.stringify(snapshot)}`, { cause });
    }
  };
  return { f, relay, agent, key, post, deviceId, waitForRun };
}

test('local CLI execution uses outbound WSS, isolated worktree, durable pointers and outcome outbox without an API driver', async t => {
  const calls: HarnessTurnOptions[] = [], vendorId = randomUUID();
  const f = await setup(t, async options => {
    calls.push(options); options.onInitSession(vendorId); options.onProgress('Inspecting local worktree');
    await writeFile(path.join(options.worktreePath, 'seed.txt'), 'changed in worktree\n');
    return { vendorSessionId: vendorId, finalText: 'Implemented in the isolated worktree', deferred: false };
  });
  assert.equal(f.relay.runtime.localCli, true); assert.equal(calls.length, 0);
  const response = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Implement the change', harness: 'codex', dedupeKey: 'direct-run' });
  assert.equal(response.status, 202);
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).some(event => event.status === 'done'),
    'waiting for the isolated CLI run to finish');
  const session = f.relay.runtime.store.listSessions(f.key)[0]!;
  assert.equal(session.harness, 'codex'); assert.equal(session.vendorSessionId, vendorId); assert.equal(session.messages.length, 0);
  assert.notEqual(session.worktreePath, f.f.root); assert.ok(session.branchName); assert.equal(session.turnCount, 1);
  assert.ok(session.lastDiffStat?.includes('seed.txt')); assert.ok(session.lastSummary?.includes('Implemented'));
  assert.equal(await readFile(path.join(f.f.root, 'seed.txt'), 'utf8'), 'seed\n');
  assert.ok(f.relay.runtime.store.listOutbox(f.key).some(item => item.kind === 'outcome'));
  assert.equal((await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Implement the change', harness: 'codex', dedupeKey: 'direct-run' })).status, 200);
  assert.equal(calls.length, 1);
});

test('replies resume exact vendor session; changing engines retains worktree and transfers summary', async t => {
  const calls: HarnessTurnOptions[] = [];
  const f = await setup(t, async options => {
    calls.push(options); const id = options.vendorSessionId || randomUUID(); options.onInitSession(id);
    return { vendorSessionId: id, finalText: `${options.harnessInfo.kind} wrote an evidence summary`, deferred: false };
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'start', harness: 'claude' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 1,
    'waiting for the initial Claude session to finish');
  const session = f.relay.runtime.store.listSessions(f.key)[0]!;
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'continue', sessionId: session.id });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2,
    'waiting for the Claude session to resume');
  assert.equal(calls[1]!.vendorSessionId, calls[0]!.vendorSessionId || session.vendorSessionId);
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'review', sessionId: session.id, harness: 'codex' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 3,
    'waiting for the Codex handoff to finish');
  assert.equal(calls[2]!.vendorSessionId, undefined); assert.equal(calls[2]!.worktreePath, calls[0]!.worktreePath);
  assert.ok(calls[2]!.prompt.includes('claude wrote an evidence summary'));
  assert.equal(f.relay.runtime.store.listSessions(f.key).length, 1);
});

test('a disconnected CLI is not replayed and a queued reply resumes its saved session after reconnecting', { timeout: 30000 }, async t => {
  const calls: HarnessTurnOptions[] = [], vendorId = randomUUID();
  let aborted = false;
  const f = await setup(t, async options => {
    calls.push(options); options.onInitSession(vendorId);
    if (calls.length === 1) {
      await writeFile(path.join(options.worktreePath, 'seed.txt'), 'saved before disconnect\n');
      await new Promise<void>(resolve => {
        const stop = () => { aborted = true; resolve(); };
        if (options.signal?.aborted) stop();
        else options.signal!.addEventListener('abort', stop, { once: true });
      });
      throw new Error('Disconnected CLI stopped');
    }
    assert.equal(await readFile(path.join(options.worktreePath, 'seed.txt'), 'utf8'), 'saved before disconnect\n');
    return { vendorSessionId: vendorId, finalText: 'Continued from the saved local worktree', deferred: false };
  });
  const initial = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Start work', harness: 'codex' });
  assert.equal(initial.status, 202);
  const eventId = (await initial.json() as { id: string }).id;
  const session = await waitFor(() => f.relay.runtime.store.listSessions(f.key).find(item => item.vendorSessionId === vendorId), localRunTimeoutMs);
  await waitFor(() => calls.length === 1);
  f.relay.hub.disconnect(f.deviceId);
  await waitFor(() => aborted && f.relay.runtime.store.getEvent(eventId)?.status === 'failed');
  const reply = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Inspect and continue the saved work', sessionId: session.id });
  assert.equal(reply.status, 202);
  const replyId = (await reply.json() as { id: string }).id;
  await waitFor(() => f.relay.runtime.store.getEvent(replyId)?.status === 'done', localRunTimeoutMs);
  assert.equal(calls.length, 2, 'disconnecting must not replay the original event');
  assert.equal(calls[1]!.vendorSessionId, vendorId);
  assert.equal(calls[1]!.worktreePath, calls[0]!.worktreePath);
  assert.equal(f.relay.runtime.store.getEvent(eventId)?.status, 'failed');
  assert.equal(f.relay.runtime.store.listSessions(f.key).length, 1);
  assert.equal(f.relay.runtime.store.listOutbox(f.key).filter(item => item.kind === 'outcome').length, 1);
});

test('cold approval releases worker and resumes one matching command exactly once', async t => {
  const decisions: string[] = [], paths: string[] = [], vendorId = randomUUID();
  const f = await setup(t, async options => {
    options.onInitSession(vendorId); paths.push(options.worktreePath);
    const decision = await options.onApprovalGate('Bash', { command: 'git push origin feature', cwd: options.worktreePath });
    decisions.push(decision);
    return { vendorSessionId: vendorId, finalText: decision === 'allow' ? 'Approved action finished' : '', deferred: decision === 'defer' };
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'push', harness: 'claude' });
  await f.waitForRun(() => f.relay.runtime.store.listSessions(f.key).some(session => session.status === 'waiting_approval')
    && f.relay.runtime.worker.activeScopeKeys().length === 0, 'waiting for cold approval to persist and release its worker');
  assert.deepEqual(decisions, ['defer']);
  const call = f.relay.runtime.store.listDeferred(f.key)[0]!;
  assert.equal(call.preview.localHarness, true); assert.match(String(call.preview.cmdDigest), /^[a-f0-9]{64}$/);
  const approved = await f.post(`/api/runtime/approvals/${call.id}/resolve`, { decision: 'approved' });
  assert.equal(approved.status, 200, await approved.text());
  await f.waitForRun(() => decisions.length === 2 && f.relay.runtime.store.listSessions(f.key)[0]?.status === 'idle',
    'waiting for the approved command to resume exactly once');
  assert.deepEqual(decisions, ['defer', 'allow']); assert.equal(paths[0], paths[1]);
  assert.equal(f.relay.runtime.store.getDeferred(call.id)?.state, 'executed');
  assert.equal((await f.post(`/api/runtime/approvals/${call.id}/resolve`, { decision: 'approved' })).status, 409);
});

test('hot approval continues the same local CLI turn without scheduling a second run', async t => {
  let calls = 0;
  const f = await setup(t, async options => {
    calls++; options.onInitSession(randomUUID());
    const decision = await options.onApprovalGate('Edit', { file_path: 'seed.txt', old_string: 'seed', new_string: 'next' });
    assert.equal(decision, 'allow');
    return { vendorSessionId: randomUUID(), finalText: 'Hot-approved edit finished', deferred: false };
  }, 4000);
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'edit', harness: 'claude' });
  const call = await f.waitForRun(() => f.relay.runtime.store.listDeferred(f.key)[0],
    'waiting for a hot approval request');
  assert.match(String(call.preview.diffPreview), /--- before\nseed\n\+\+\+ after\nnext/);
  assert.equal((await f.post(`/api/runtime/approvals/${call.id}/resolve`, { decision: 'approved' })).status, 200);
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key)[0]?.status === 'done',
    'waiting for the hot-approved turn to finish');
  assert.equal(calls, 1); assert.equal(f.relay.runtime.store.listEvents(f.key).length, 1);
});

test('native approval snapshots reject denied paths including move targets and command action paths', async t => {
  const f = await setup(t, async options => {
    options.onInitSession(randomUUID());
    const hidden = '.env';
    await writeFile(path.join(options.worktreePath, hidden), 'test-only excluded fixture\n');
    await link(path.join(options.worktreePath, 'seed.txt'), path.join(options.worktreePath, 'linked-seed.txt'));
    assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, hidden) }), 'deny');
    assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, '..', 'outside.txt') }), 'deny');
    assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, 'linked-seed.txt') }), 'deny');
    if (process.platform === 'win32') assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, '.env.') }), 'deny');
    for (const note of ['MEMORY.md', 'env-gotchas.md', 'recent-alerts.md']) {
      assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, '.homeagent', note) }), 'allow');
    }
    assert.equal(await options.onApprovalGate('Read', { file_path: path.join(options.worktreePath, '.homeagent', '.ha-memory-sync.json') }), 'deny');
    assert.equal(await options.onApprovalGate('item/fileChange/requestApproval', {
      changes: [{ path: 'seed.txt', diff: '+content', kind: { type: 'update', move_path: hidden } }],
    }), 'deny');
    assert.equal(await options.onApprovalGate('item/fileChange/requestApproval', {
      paths: [hidden], changes: [{ path: hidden, diff: '+content', kind: { type: 'add' } }],
    }), 'deny');
    assert.equal(await options.onApprovalGate('item/commandExecution/requestApproval', {
      command: 'cat .env', cwd: options.worktreePath, commandActions: [{ command: 'cat .env', path: hidden }],
    }), 'deny');
    return { vendorSessionId: randomUUID(), finalText: 'Denied protected native paths', deferred: false };
  });
  f.f.config.projects[0]!.deniedNames.push('.env');
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Check protected paths', harness: 'codex' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key)[0]?.status === 'done',
    'waiting for the protected-path checks to finish');
  assert.equal(f.relay.runtime.store.listDeferred(f.key).length, 0, 'protected paths must never be offered for human override');
});

test('revoking a device aborts its local CLI and prevents further progress', async t => {
  let started = false, aborted = false;
  const f = await setup(t, async options => {
    started = true; options.onInitSession(randomUUID());
    await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    throw new Error('CLI was cancelled');
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'long work', harness: 'codex' });
  await f.waitForRun(() => started, 'waiting for the CLI run before pausing the device');
  assert.equal((await f.post(`/api/devices/${f.deviceId}/pause`, {})).status, 200);
  await waitFor(() => aborted); await waitFor(() => f.relay.runtime.worker.activeScopeKeys().length === 0);
  assert.equal(f.relay.runtime.store.listEvents(f.key)[0]?.status, 'failed');
});

test('native shell requests cannot bypass an omitted Git grant through human approval', async t => {
  let decision = '';
  const f = await setup(t, async options => {
    options.onInitSession(randomUUID());
    decision = await options.onApprovalGate('Bash', { command: 'git push origin feature', cwd: options.worktreePath });
    return { vendorSessionId: randomUUID(), finalText: 'Shell capability ceiling checked', deferred: false };
  });
  const narrowed = await f.post('/api/runtime/scopes', { scopeKey: f.key, deviceId: f.deviceId, projectId: 'workspace',
    allowWrites: true, allowExecution: true, allowGit: false, worktreeOnly: true });
  assert.equal(narrowed.status, 200, await narrowed.text());
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Inspect the native command ceiling', harness: 'claude' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key)[0]?.status === 'done',
    'waiting for the native command ceiling check to finish');
  assert.equal(decision, 'deny');
  assert.equal(f.relay.runtime.store.listDeferred(f.key).length, 0, 'scope ceilings cannot be overridden by an approval card');
});

test('local IPC bridge schedules follow-ups, hands off the same worktree and deduplicates notifications', async t => {
  const calls: HarnessTurnOptions[] = [];
  const f = await setup(t, async options => {
    calls.push(options); const vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId);
    if (calls.length === 1) {
      assert.equal((await bridgeCall(options, { kind: 'set_followup', delaySec: 60, prompt: 'Check once more' })).ok, true);
      assert.equal((await bridgeCall(options, { kind: 'delegate_peer', targetHarness: 'codex', prompt: 'Review this worktree' })).ok, true);
      const alert = { kind: 'send_outbox', level: 'warn', title: 'Review needed', body: 'One evidence-backed finding', fingerprint: 'one-finding' };
      assert.equal((await bridgeCall(options, alert)).ok, true); assert.equal((await bridgeCall(options, alert)).ok, true);
    }
    return { vendorSessionId, finalText: `${options.harnessInfo.kind} completed`, deferred: false };
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Build then review', harness: 'claude' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length >= 2,
    'waiting for the IPC bridge handoff and peer review to finish');
  assert.equal(calls[1]?.harnessInfo.kind, 'codex'); assert.equal(calls[1]?.worktreePath, calls[0]?.worktreePath);
  assert.ok(f.relay.runtime.store.listTimers(f.key).some(timer => timer.kind === 'follow_up' && timer.sessionId === calls[0]!.sessionId));
  assert.equal(f.relay.runtime.store.listOutbox(f.key).filter(item => item.dedupeKey === 'one-finding').length, 1);
});

test('nightly read-only maintenance applies bounded shared memory and mirrors it to the dashboard', async t => {
  const calls: HarnessTurnOptions[] = [];
  const f = await setup(t, async options => {
    calls.push(options); const vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId);
    return { vendorSessionId, finalText: options.readOnly ? JSON.stringify({ homeagentMemory: '# Shared evidence\n\nUse npm run verify.\n' }) : 'The project uses npm run verify.', deferred: false };
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Inspect project', harness: 'codex' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key)[0]?.status === 'done',
    'waiting for the initial CLI session before nightly maintenance');
  f.relay.runtime.store.putTimer({ id: randomUUID(), scopeKey: f.key, kind: 'dreaming', cronExpr: null, intervalSec: 86400, sessionId: null, precheck: null, lastHash: null, nextRunAt: Date.now() - 1, prompt: 'Consolidate project memory', enabled: true, followupDepth: 0 });
  await f.relay.runtime.timers.tick();
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2,
    'waiting for nightly maintenance to finish');
  assert.equal(calls[1]?.readOnly, true); assert.ok(calls[1]?.prompt.includes('The project uses npm run verify.'));
  assert.equal(await readFile(path.join(calls[1]!.worktreePath, '.homeagent', 'MEMORY.md'), 'utf8'), '# Shared evidence\n\nUse npm run verify.\n');
  assert.equal(await f.relay.runtime.memory.read(f.key, 'MEMORY.md'), '# Shared evidence\n\nUse npm run verify.\n');
});

test('local schedules require probes for every high-frequency cron window and reject invalid cron as input', async t => {
  const f = await setup(t, async () => { throw new Error('Creating future timers must not start a CLI'); });
  const nightly = f.relay.runtime.store.listTimers(f.key).find(timer => timer.kind === 'dreaming')!;
  assert.equal(nightly.cronExpr, '30 3 * * *');
  assert.equal(nightly.intervalSec, null, 'Nightly maintenance follows local wall time across clock changes');
  const due = new Date(Date.now() + 2 * 86400000);
  due.setHours(9, 30, 0, 0);
  const body = { scopeKey: f.key, prompt: 'Check only when state changes', cronExpr: '0,30 9 * * *', nextRunAt: due.getTime() };
  // The gap after 09:30 is longer than an hour, but each day's 09:00→09:30 gap is not.
  const rejected = await f.post('/api/runtime/timers', body);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json() as { error: string }).error, 'precheck_required');
  const accepted = await f.post('/api/runtime/timers', { ...body,
    precheck: { executable: process.execPath, args: ['-e', 'console.log("stable")'], cwd: '.', timeoutMs: 5000 } });
  assert.equal(accepted.status, 201, await accepted.text());
  assert.equal((await f.post('/api/runtime/timers', { ...body, cronExpr: '15 9,10 * * *' })).status, 201);
  const invalid = await f.post('/api/runtime/timers', { ...body, cronExpr: '60 9 * * *' });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json() as { error: string }).error, 'invalid_timer');
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);
});

test('new CLI sessions share local notes without replacing native memory with a stale Server mirror', async t => {
  const prompts: string[] = [], notes: string[] = [];
  const finish = Promise.withResolvers<void>();
  let running = false;
  const f = await setup(t, async options => {
    prompts.push(options.prompt);
    options.onInitSession(randomUUID());
    if (prompts.length === 1) {
      await writeFile(path.join(options.worktreePath, '.homeagent', 'MEMORY.md'), '# Native CLI knowledge\n');
      await writeFile(path.join(options.worktreePath, '.homeagent', 'env-gotchas.md'), '# Use the project environment\n');
    } else notes.push(await readFile(path.join(options.worktreePath, '.homeagent', 'env-gotchas.md'), 'utf8'));
    if (prompts.length === 4) {
      running = true;
      await finish.promise;
      await writeFile(path.join(options.worktreePath, '.homeagent', 'MEMORY.md'), '# Earlier CLI result\n');
    }
    return { vendorSessionId: randomUUID(), finalText: 'Shared memory checked', deferred: false };
  });
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Record project knowledge' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 1,
    'waiting for the first shared-memory CLI session to finish');
  assert.equal(await f.relay.runtime.memory.read(f.key, 'MEMORY.md'), '# Native CLI knowledge\n');
  // A local human edit is newer than the control-plane mirror.
  await writeFile(path.join(f.f.root, '.homeagent', 'MEMORY.md'), '# Local human update\n');
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Start a fresh session' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2,
    'waiting for the fresh CLI session to finish');
  assert.match(prompts[1]!, /# Local human update/);
  assert.equal(notes[0], '# Use the project environment\n');
  assert.equal(await f.relay.runtime.memory.read(f.key, 'MEMORY.md'), '# Local human update\n');
  assert.equal((await f.post('/api/runtime/memory', { scopeKey: f.key, path: 'memory.md', content: '# Explicit dashboard draft\n' })).status, 200);
  await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Apply the saved draft' });
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 3,
    'waiting for the dashboard memory draft to apply');
  assert.match(prompts[2]!, /# Explicit dashboard draft/);
  assert.equal(notes[1], '# Use the project environment\n');
  assert.equal(f.relay.store.get('runtimeMemoryDrafts', f.key), undefined);
  try {
    await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Inspect while the user writes a new draft' });
    await f.waitForRun(() => running, 'waiting for the fourth CLI session to start');
    await f.relay.runtime.writeMemory(f.key, 'MEMORY.md', '# Dashboard draft saved during the run\n');
  } finally { finish.resolve(); }
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 4,
    'waiting for the in-flight dashboard draft run to finish');
  assert.equal(await f.relay.runtime.memory.read(f.key, 'MEMORY.md'), '# Dashboard draft saved during the run\n');
  assert.equal(f.relay.store.get<{ content: string }>('runtimeMemoryDrafts', f.key)?.content, '# Dashboard draft saved during the run\n');
});
