import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile, link } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { Agent } from '../src/runner/agent.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, secret, type Device } from '../src/server/store.js';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';
import { RUNNER_PROTOCOL } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, runExecuteSchema, type HarnessKind, type RunExecute } from '../src/shared/protocol-v2.js';
import type { RuntimeEvent, RuntimeSession, ScopeBinding } from '../src/runtime/types.js';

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

// A protocol-only Runner proves Server admission without enabling the operator's
// Runner or invoking any installed/vendor CLI.
async function connectProtocolPeer(t: TestContext, f: Awaited<ReturnType<typeof setup>>, options: {
  native?: boolean; turnSettings?: boolean; catalog?: boolean; autoFinish?: boolean; harnesses?: HarnessKind[];
} = {}) {
  await f.agent.close();
  const socket = new WebSocket(new URL('/runner', f.agent.config.server).href.replace(/^http/, 'ws'), {
    headers: { authorization: `Bearer ${f.agent.credential.token}`, 'X-Device-ID': f.deviceId },
  });
  t.after(() => socket.terminate());
  const frames: Array<Record<string, any>> = [];
  const send = (frame: unknown) => socket.send(JSON.stringify(frame));
  socket.on('message', data => {
    const frame = JSON.parse(data.toString()); frames.push(frame);
    if (frame.type === 'welcome' || frame.type === 'permissions') {
      send({ type: 'permissions_applied', revision: frame.permissions.revision,
        projects: frame.permissions.projects.map(({ id, name, readOnly, commandMode, filesystemScope, allowGitWrite, allowGitNetwork, allowGitPush }: Record<string, unknown>) =>
          ({ id, name, readOnly, commandMode, filesystemScope, allowGitWrite, allowGitNetwork, allowGitPush, commands: [] })) });
    } else if (frame.type === 'run.execute' && options.autoFinish !== false) {
      send({ type: 'run.init_ack', eventId: frame.eventId, sessionId: frame.sessionId,
        worktreePath: frame.worktreePath ?? (frame.useIsolatedWorktree ? f.f.outside : f.f.root), branchName: frame.branchName ?? 'fixture' });
      send({ type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId, outcome: 'completed', finalText: 'Protocol fixture complete' });
    }
  });
  await once(socket, 'open');
  send({ type: 'hello', protocol: RUNNER_PROTOCOL, name: 'Protocol fixture', platform: process.platform, version: 'fixture', instanceId: randomUUID(), projects: [],
    capabilities: [LOCAL_HARNESS_CAPABILITY, ...(options.turnSettings === false ? [] : [LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY]), ...(options.native === false ? [] : [LOCAL_HARNESS_NATIVE_FULL_CAPABILITY])] });
  const welcome = await waitFor(() => frames.find(frame => frame.type === 'welcome'));
  await waitFor(() => f.relay.store.get<Device>('devices', f.deviceId)?.permissionAppliedRevision === f.relay.store.get<Device>('devices', f.deviceId)?.permissions?.revision);
  const catalog = async () => {
    const marker = randomUUID();
    send({ type: 'runner.hello', runnerId: f.deviceId, platform: process.platform,
      harnesses: (options.harnesses ?? ['codex', 'pi']).map(kind => ({ kind, executablePath: process.execPath, version: marker })),
      workspaces: { workspace: f.f.root }, ...(options.turnSettings === false ? {} : { models: [{ harness: 'pi', id: 'fixture/pi', thinking: ['low', 'high'] }] }) });
    await waitFor(() => f.relay.store.get<{ harnesses: Array<{ version: string }> }>('runnerHarnesses', f.deviceId)?.harnesses[0]?.version === marker);
  };
  if (options.catalog !== false) await catalog();
  return { socket, frames, send, welcome, catalog };
}

async function enableNativePolicy(f: Awaited<ReturnType<typeof setup>>) {
  const device = f.relay.store.get<Device>('devices', f.deviceId)!;
  const revision = device.permissions!.revision + 1;
  const permissions = await f.post(`/api/devices/${f.deviceId}/permissions`, { expectedRevision: device.permissions!.revision, durationMinutes: null,
    projects: device.permissions!.projects.map(project => ({ ...project, readOnly: false, filesystemScope: 'device', commandMode: 'unrestricted', allowGitWrite: true, allowGitNetwork: true, allowGitPush: true })) });
  assert.equal(permissions.status, 200, await permissions.text());
  await waitFor(() => f.relay.store.get<Device>('devices', f.deviceId)?.permissionAppliedRevision === revision);
  const scope = await f.post('/api/runtime/scopes', { scopeKey: f.key, deviceId: f.deviceId, projectId: 'workspace', allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: false });
  assert.equal(scope.status, 200, await scope.text());
}

const nativeDispatch = (f: Awaited<ReturnType<typeof setup>>, event: RuntimeEvent, session: RuntimeSession) =>
  (f.relay.runtime as unknown as { executeLocal(scope: ScopeBinding, event: RuntimeEvent, session: RuntimeSession, signal: AbortSignal): Promise<unknown> })
    .executeLocal(f.relay.runtime.store.getScope(f.key)!, event, session, new AbortController().signal);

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

test('Pi runs writable by default and respects explicit read-only access in the same session', async t => {
  const calls: HarnessTurnOptions[] = [], vendorSessionId = randomUUID();
  const f = await setup(t, async options => {
    calls.push(options); options.onInitSession(vendorSessionId);
    return { vendorSessionId, finalText: 'Pi inspected the workspace', deferred: false };
  });
  const dispatch = t.mock.method(f.relay.hub, 'executeLocal', f.relay.hub.executeLocal.bind(f.relay.hub));
  const model = 'provider/pi-model', thinking = 'high';
  const first = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Start a Pi session', harness: 'pi', model, thinking });
  assert.equal(first.status, 202);
  const session = await f.waitForRun(() => f.relay.runtime.store.listSessions(f.key).find(item => item.status === 'idle' && item.turnCount === 1),
    'waiting for the writable Pi turn to finish');
  assert.equal(calls[0]?.harnessInfo.kind, 'pi');
  assert.equal(calls[0]?.readOnly, false);
  const frame = dispatch.mock.calls[0]!.arguments[1];
  assert.equal(frame.access, 'worktree');
  assert.equal(frame.useIsolatedWorktree, true);
  assert.equal(frame.model, model);
  assert.equal(frame.thinking, thinking);

  const reply = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Read only this turn', sessionId: session.id, access: 'readonly' });
  assert.equal(reply.status, 202);
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2,
    'waiting for the read-only Pi turn to finish');
  assert.equal(calls[1]?.harnessInfo.kind, 'pi');
  assert.equal(calls[1]?.readOnly, true);
  assert.equal(calls[1]?.worktreePath, calls[0]?.worktreePath);
  assert.equal(dispatch.mock.calls[1]?.arguments[1].access, 'readonly');
});

test('full access starts a new session in the project root but still requests command approval', async t => {
  const f = await setup(t, async options => {
    assert.equal(options.readOnly, false);
    assert.equal(path.resolve(options.worktreePath), path.resolve(f.f.root));
    assert.equal(options.nativeFullAccess, undefined, 'legacy full never enables native CLI bypass');
    const vendorSessionId = randomUUID(); options.onInitSession(vendorSessionId);
    const decision = await options.onApprovalGate('Bash', { command: 'echo approval-fixture', cwd: options.worktreePath });
    assert.equal(decision, 'defer');
    return { vendorSessionId, finalText: '', deferred: true };
  });
  const scope = await f.post('/api/runtime/scopes', { scopeKey: f.key, deviceId: f.deviceId, projectId: 'workspace',
    allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: false });
  assert.equal(scope.status, 200, await scope.text());
  const turn = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Check command approval', harness: 'pi', access: 'full' });
  assert.equal(turn.status, 202);
  const approval = await f.waitForRun(() => f.relay.runtime.store.listSessions(f.key)[0]?.status === 'waiting_approval'
    && f.relay.runtime.store.listDeferred(f.key).find(call => call.state === 'pending'), 'waiting for the full-access command approval');
  assert.equal(approval.toolName, 'Bash');
});

test('native full requires browser admission, local opt-in, an explicit installed engine and both policies', async t => {
  const f = await setup(t, async () => { throw new Error('No CLI should run in the protocol fixture'); });
  const peer = await connectProtocolPeer(t, f);
  assert.ok(peer.welcome.runtimeFeatures.includes(LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY));
  assert.ok(peer.welcome.runtimeFeatures.includes(LOCAL_HARNESS_NATIVE_FULL_CAPABILITY));
  await enableNativePolicy(f);
  const event = { scopeKey: f.key, text: 'Explicit native turn', access: 'native_full', harness: 'codex' };
  const currentScope = f.relay.runtime.store.getScope(f.key)!;
  const device = f.relay.store.get<Device>('devices', f.deviceId)!;
  const unavailable = async (body: unknown = event) => {
    assert.deepEqual(f.relay.runtime.state().scopeEngines[0]!.nativeFull, []);
    assert.ok(f.relay.runtime.state().scopeEngines[0]!.nativeFullReason);
    const result = await f.post('/api/runtime/events', body);
    assert.equal(result.status, 409);
    assert.equal((await result.json() as { error: string }).error, 'native_full_unavailable');
  };
  for (const patch of [{ allowWrites: false }, { allowExecution: false }, { allowGit: false }, { worktreeOnly: true }, { enabled: false }]) {
    f.relay.runtime.store.upsertScope({ ...currentScope, ...patch });
    await unavailable();
    f.relay.runtime.store.upsertScope(currentScope);
  }
  for (const patch of [{ readOnly: true }, { filesystemScope: 'project' }, { commandMode: 'allowlist' }, { allowGitWrite: false }, { allowGitNetwork: false }, { allowGitPush: false }]) {
    const changed = structuredClone(device); Object.assign(changed.permissions!.projects[0]!, patch);
    f.relay.store.put('devices', f.deviceId, changed); await unavailable();
    f.relay.store.put('devices', f.deviceId, device);
    const applied = structuredClone(device); Object.assign(applied.projects[0] as Record<string, unknown>, patch);
    f.relay.store.put('devices', f.deviceId, applied); await unavailable();
    f.relay.store.put('devices', f.deviceId, device);
  }
  for (const patch of [{ revoked: true }, { paused: true }, { permissionError: 'fixture failure' }, { permissionAppliedRevision: -1 }, { assistSessionId: randomUUID() }]) {
    f.relay.store.put('devices', f.deviceId, { ...device, ...patch }); await unavailable();
    f.relay.store.put('devices', f.deviceId, device);
  }
  const noHarness = await f.post('/api/runtime/events', { ...event, harness: undefined });
  assert.equal(noHarness.status, 409);
  assert.equal((await noHarness.json() as { error: string }).error, 'native_full_unavailable');
  const wrongHarness = await f.post('/api/runtime/events', { ...event, harness: 'claude' });
  assert.equal(wrongHarness.status, 409);
  assert.equal((await wrongHarness.json() as { error: string }).error, 'native_full_unavailable');
  assert.deepEqual(f.relay.runtime.state().scopeEngines[0]!.nativeFull, ['codex', 'pi']);
  assert.ok(f.relay.runtime.state().scopeAccess[0]!.access.includes('native_full'));
  for (const source of ['webhook', 'timer', 'approval', 'peer_handoff', 'mcp:test', 'user_native']) {
    assert.throws(() => f.relay.runtime.submit(f.key, event.text, { source, payload: { access: 'native_full', harness: 'codex' } }), { code: 'native_full_operator_only' });
  }
  const bodySpoof = await f.post('/api/runtime/events', { ...event, source: 'user_native', nativeBindingRevision: currentScope.updatedAt });
  assert.equal(bodySpoof.status, 400);
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);
  peer.socket.terminate(); await once(peer.socket, 'close');
  const optedOut = await connectProtocolPeer(t, f, { native: false });
  assert.equal(optedOut.socket.readyState, WebSocket.OPEN);
  await unavailable();
});

test('native browser sends persist an exact revision, keep workspace choice independent and never elevate later events', async t => {
  const f = await setup(t, async () => { throw new Error('No CLI should run in the protocol fixture'); });
  const peer = await connectProtocolPeer(t, f); await enableNativePolicy(f);
  const post = async (body: Record<string, unknown>, expected: number) => {
    const response = await f.post('/api/runtime/events', { scopeKey: f.key, ...body });
    assert.equal(response.status, 202, await response.clone().text());
    await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === expected, 'waiting for the native protocol fixture');
    return (await response.json() as RuntimeEvent);
  };
  const initial = await post({ text: 'Native new isolated session', harness: 'codex', access: 'native_full', dedupeKey: 'native-once' }, 1);
  assert.equal(initial.source, 'user_native');
  assert.equal(initial.payload.nativeBindingRevision, f.relay.runtime.store.getScope(f.key)!.updatedAt);
  const nativeFrame = peer.frames.find(frame => frame.type === 'run.execute')!;
  assert.equal(nativeFrame.access, 'native_full'); assert.equal(nativeFrame.useIsolatedWorktree, true);
  assert.equal(nativeFrame.readOnly, false); assert.equal(nativeFrame.principal.machineAccess, false, 'ordinary MCP/file tool grants stay narrow');
  assert.equal((await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Native new isolated session', harness: 'codex', access: 'native_full', dedupeKey: 'native-once' })).status, 200);
  const sessionId = f.relay.runtime.store.getEvent(initial.id)!.sessionId!;
  await post({ text: 'Native continuation with explicit workspace choice', sessionId, harness: 'codex', access: 'native_full', isolatedWorktree: false }, 2);
  const nativeResume = peer.frames.filter(frame => frame.type === 'run.execute')[1]!;
  assert.equal(nativeResume.useIsolatedWorktree, false);
  assert.equal(nativeResume.worktreePath, f.f.outside, 'a native continuation retains the exact saved cwd');
  await post({ text: 'Ordinary continuation', sessionId }, 3);
  const regular = peer.frames.filter(frame => frame.type === 'run.execute')[2]!;
  assert.equal(regular.access, 'worktree'); assert.equal(regular.worktreePath, f.f.outside);
  const audit = f.relay.store.audits().find(row => row.tool === 'runtime.event.native_full.codex' && row.argsHash === hash(JSON.stringify({ scopeKey: f.key, eventId: initial.id, access: 'native_full', harness: 'codex' })));
  assert.ok(audit, 'native mode and explicit engine are included in administrator audit hashing');
  const inspected = JSON.stringify(f.relay.runtime.state().scopeEngines);
  assert.ok(!inspected.includes(process.execPath)); assert.ok(!inspected.includes(f.f.root));
});

test('native dispatch rechecks current policies, exact binding and event provenance before sending a frame', async t => {
  const f = await setup(t, async () => { throw new Error('No CLI should run in the protocol fixture'); });
  const peer = await connectProtocolPeer(t, f); await enableNativePolicy(f);
  const pausedWake = t.mock.method(f.relay.runtime.worker, 'wake', async () => {});
  const response = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Queued native request', access: 'native_full', harness: 'codex' });
  assert.equal(response.status, 202);
  const event = await response.json() as RuntimeEvent;
  const session = f.relay.runtime.store.createSession(f.key), scope = f.relay.runtime.store.getScope(f.key)!;
  const device = f.relay.store.get<Device>('devices', f.deviceId)!;
  for (const source of ['user', 'webhook', 'runner', 'timer', 'approval', 'peer_handoff', 'mcp:test']) {
    await assert.rejects(nativeDispatch(f, { ...event, source }, session), { code: 'native_full_operator_only' });
  }
  for (const payload of [{ nativeBindingRevision: undefined }, { nativeBindingRevision: scope.updatedAt - 1 }, { kind: 'dreaming' }, { deferredId: randomUUID() }, { maintenance: true }, { readOnly: true }, { oneShotApprovedDigest: {} }, { harness: 'claude' }]) {
    await assert.rejects(nativeDispatch(f, { ...event, payload: { ...event.payload, ...payload } }, session), { code: 'native_full_unavailable' });
  }
  for (const patch of [{ allowGit: false }, { worktreeOnly: true }, { updatedAt: scope.updatedAt + 1 }, { rootHash: hash('changed') }, { permissionRevision: scope.permissionRevision! + 1 }]) {
    f.relay.runtime.store.upsertScope({ ...scope, ...patch });
    await assert.rejects(nativeDispatch(f, event, session), { code: 'native_full_unavailable' });
    f.relay.runtime.store.upsertScope(scope);
  }
  for (const patch of [{ revoked: true }, { permissionAppliedRevision: -1 }, { permissions: { ...device.permissions!, revision: device.permissions!.revision + 1 } }, { permissions: { ...device.permissions!, expiresAt: Date.now() - 1, fallbackProjects: [] } }]) {
    f.relay.store.put('devices', f.deviceId, { ...device, ...patch });
    await assert.rejects(nativeDispatch(f, event, session), { code: 'native_full_unavailable' });
    f.relay.store.put('devices', f.deviceId, device);
  }
  const narrowed = structuredClone(device); narrowed.permissions!.projects[0]!.commandMode = 'allowlist';
  f.relay.store.put('devices', f.deviceId, narrowed);
  await assert.rejects(nativeDispatch(f, event, session), { code: 'native_full_unavailable' });
  f.relay.store.put('devices', f.deviceId, device);
  const frame = runExecuteSchema.parse({ type: 'run.execute', eventId: randomUUID(), sessionId: session.id, scopeKey: f.key, projectSlug: 'workspace', harness: 'codex', access: 'native_full', principal: f.relay.runtime.principal(scope), useIsolatedWorktree: true, prompt: 'Hub defense', maxTurns: 1 });
  for (const patch of [{ readOnly: true }, { maintenance: true }, { oneShotApprovedDigest: { cmdDigest: 'a'.repeat(64), expiresAt: Date.now() + 10000 } }, { principal: { ...frame.principal, unrestrictedExecution: false } }, { principal: { ...frame.principal, scopes: ['read', 'write', 'execute'] } }]) {
    assert.throws(() => f.relay.hub.executeLocal(scope, { ...frame, ...patch } as RunExecute, () => {}), { code: 'native_full_unavailable' });
  }
  assert.equal(peer.frames.filter(frame => frame.type === 'run.execute').length, 0);
  peer.send({ type: 'runner.hello', runnerId: f.deviceId, platform: process.platform,
    harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'missing-project' }], workspaces: {} });
  await waitFor(() => f.relay.store.get<{ harnesses: Array<{ version: string }> }>('runnerHarnesses', f.deviceId)?.harnesses[0]?.version === 'missing-project');
  await assert.rejects(nativeDispatch(f, event, session), { code: 'native_full_unavailable' });
  peer.socket.terminate(); await once(peer.socket, 'close');
  const replacement = await connectProtocolPeer(t, f, { catalog: false });
  assert.deepEqual(f.relay.runtime.state().scopeEngines[0]!.nativeFull, [], 'retained hello cannot authorize a new connection');
  assert.ok(f.relay.hub.localHarnessInfo(f.deviceId), 'cached catalog remains available for display');
  assert.equal(f.relay.hub.localHarnessInfo(f.deviceId, true), undefined, 'execution requires this connection to attest its catalog');
  const ordinary = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Wait for the replacement engine catalog', harness: 'codex' });
  assert.equal(ordinary.status, 202);
  const ordinaryId = (await ordinary.json() as { id: string }).id;
  assert.equal(f.relay.runtime.store.getEvent(ordinaryId)?.status, 'pending');
  assert.equal(replacement.frames.filter(frame => frame.type === 'run.execute').length, 0);
  await assert.rejects(nativeDispatch(f, event, session), { code: 'native_full_unavailable' });
  // The native event above is dispatched manually by this test. Retire its
  // queue entry, then restore the real worker for the queued ordinary request.
  f.relay.runtime.store.markEvent(event.id, 'done');
  pausedWake.mock.restore();
  await replacement.catalog();
  await f.waitForRun(() => f.relay.runtime.store.getEvent(ordinaryId)?.status === 'done', 'queued event awaits the replacement current catalog');
  await nativeDispatch(f, event, session);
  assert.equal(replacement.frames.filter(frame => frame.type === 'run.execute').length, 2);
});

test('native bridge follow-ups and peer handoffs retain normal permissions and never create approval replay', async t => {
  const f = await setup(t, async () => { throw new Error('No CLI should run in the protocol fixture'); });
  const peer = await connectProtocolPeer(t, f, { autoFinish: false }); await enableNativePolicy(f);
  const response = await f.post('/api/runtime/events', { scopeKey: f.key, text: 'Native bridge fixture', access: 'native_full', harness: 'codex' });
  assert.equal(response.status, 202);
  const native = await waitFor(() => peer.frames.find(frame => frame.type === 'run.execute'));
  peer.send({ type: 'run.init_ack', eventId: native.eventId, sessionId: native.sessionId, worktreePath: f.f.outside, branchName: 'fixture' });
  await waitFor(() => f.relay.runtime.store.getSession(native.sessionId)?.worktreePath);
  const bridge = async (action: Record<string, unknown>) => {
    const requestId = randomUUID();
    peer.send({ type: 'run.bridge_request', requestId, eventId: native.eventId, sessionId: native.sessionId, scopeKey: f.key, action });
    return waitFor(() => peer.frames.find(frame => frame.type === 'run.bridge_response' && frame.requestId === requestId));
  };
  assert.equal((await bridge({ kind: 'ask_permission', toolName: 'Bash', toolArgs: { command: 'fixture' }, riskReason: 'Unexpected native callback' })).decision, 'deny');
  assert.equal(f.relay.runtime.store.listDeferred(f.key).length, 0);
  assert.equal((await bridge({ kind: 'set_followup', delaySec: 60, prompt: 'Ordinary follow-up' })).ok, true);
  assert.equal((await bridge({ kind: 'delegate_peer', targetHarness: 'pi', prompt: 'Ordinary peer review' })).ok, true);
  const finish = (frame: Record<string, any>) => peer.send({ type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId, outcome: 'completed', finalText: 'Fixture complete' });
  finish(native);
  const handoff = await waitFor(() => peer.frames.filter(frame => frame.type === 'run.execute')[1]);
  assert.equal(handoff.access, 'worktree'); assert.equal(handoff.harness, 'pi');
  assert.equal(handoff.worktreePath, f.f.outside); assert.equal(handoff.principal.machineAccess, false);
  finish(handoff);
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2, 'waiting for the ordinary peer fixture');
  const followup = f.relay.runtime.store.listTimers(f.key).find(timer => timer.kind === 'follow_up')!;
  f.relay.runtime.store.putTimer({ ...followup, nextRunAt: Date.now() - 1 }); await f.relay.runtime.timers.tick();
  const timer = await waitFor(() => peer.frames.filter(frame => frame.type === 'run.execute')[2]);
  assert.equal(timer.access, 'worktree'); assert.equal(timer.worktreePath, f.f.outside);
  finish(timer);
  await f.waitForRun(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 3, 'waiting for the ordinary follow-up fixture');
  const inherited = f.relay.runtime.store.listEvents(f.key).filter(event => event.id !== native.eventId);
  assert.ok(inherited.every(event => event.source !== 'user_native' && event.payload.access !== 'native_full' && event.payload.nativeBindingRevision === undefined));
});

test('strict legacy Runner frames omit new settings and cannot silently accept explicit model, thinking or native', async t => {
  const f = await setup(t, async () => { throw new Error('No CLI should run in the protocol fixture'); });
  const peer = await connectProtocolPeer(t, f, { turnSettings: false, native: false }); await enableNativePolicy(f);
  t.mock.method(f.relay.runtime.worker, 'wake', async () => {});
  const scope = f.relay.runtime.store.getScope(f.key)!, session = f.relay.runtime.store.createSession(f.key);
  const frame = runExecuteSchema.parse({ type: 'run.execute', eventId: randomUUID(), sessionId: session.id, scopeKey: f.key, projectSlug: 'workspace', harness: 'codex', principal: f.relay.runtime.principal(scope), useIsolatedWorktree: true, prompt: 'Old peer fixture', maxTurns: 1 });
  const oldSchema = runExecuteSchema.omit({ access: true, model: true, thinking: true });
  await f.relay.hub.executeLocal(scope, frame, () => {});
  const first = peer.frames.find(frame => frame.type === 'run.execute')!;
  assert.equal(oldSchema.safeParse(first).success, true);
  assert.equal(Object.hasOwn(first, 'access'), false);
  for (const settings of [{ model: 'fixture' }, { thinking: 'high' as const }]) {
    assert.throws(() => f.relay.hub.executeLocal(scope, { ...frame, eventId: randomUUID(), ...settings }, () => {}), { code: 'turn_settings_unavailable' });
  }
  assert.throws(() => f.relay.hub.executeLocal(scope, { ...frame, access: 'native_full', eventId: randomUUID() }, () => {}), { code: 'native_full_unavailable' });
  await f.relay.hub.executeLocal(scope, { ...frame, eventId: randomUUID(), access: 'full', useIsolatedWorktree: false }, () => {});
  const legacyFull = peer.frames.filter(frame => frame.type === 'run.execute')[1]!;
  assert.equal(oldSchema.safeParse(legacyFull).success, true);
  assert.equal(legacyFull.useIsolatedWorktree, false); assert.equal(legacyFull.readOnly, false);
  await f.relay.hub.executeLocal(scope, { ...frame, eventId: randomUUID(), harness: 'pi' }, () => {});
  const legacyPi = peer.frames.filter(frame => frame.type === 'run.execute')[2]!;
  assert.equal(legacyPi.readOnly, true); assert.equal(oldSchema.safeParse(legacyPi).success, true);
});
