import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Agent } from '../src/runner/agent.js';
import { HarnessRuntime, localBridgeLaunch, type HarnessRuntimeOptions } from '../src/runner/harness-runtime.js';
import type { ProjectConfig } from '../src/runner/config.js';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import { RUNNER_PROTOCOL } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_MODEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_METRICS_CAPABILITY, LOCAL_WORKSPACE_FAILURE_CAPABILITY, runFinishedSchema, type InstalledHarnessInfo, type RunExecute, type RunFinished, type RunnerToServerMsg } from '../src/shared/protocol-v2.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, secret, type Device } from '../src/server/store.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

const nativeFeatures = [LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY];
const nativeProject = { filesystemScope: 'device', commandMode: 'unrestricted', allowGitWrite: true, allowGitNetwork: true, allowGitPush: true } as const;

function nativeFrame(frame: RunExecute): RunExecute {
  return { ...frame, access: 'native_full', readOnly: false,
    principal: { ...frame.principal, scopes: ['read', 'write', 'execute', 'git'], unrestrictedExecution: true } };
}

async function setup(t: TestContext, options: { runtimeFeatures?: string[]; harness?: HarnessRuntimeOptions; project?: Partial<ProjectConfig>; nativeStartupOptIn?: boolean } = {}) {
  const f = await fixture(), deviceId = randomUUID();
  const projects = structuredClone(f.config.projects).map(project => ({ ...project, ...options.project }));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/runner' });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  f.config.server = `http://127.0.0.1:${port}`;
  const scopes = [`${deviceId}:primary`, `${deviceId}:independent`];
  const authorizations = scopes.map(scope => ({ id: `runtime:${scope}`, revision: 1 }));
  const finished: RunFinished[] = [], progress: Array<Extract<RunnerToServerMsg, { type: 'run.progress' }>> = [];
  const hellos: Array<{ capabilities: string[] }> = [];
  const initializations: Array<Extract<RunnerToServerMsg, { type: 'run.init_ack' }>> = [];
  let connection: WebSocket | undefined, ready = false;
  server.on('connection', socket => {
    connection = socket;
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'hello') {
        hellos.push(message);
        socket.send(JSON.stringify({
          type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId,
          permissions: { revision: 1, projects, fallbackProjects: projects, expiresAt: null },
          authorizations, runtimeFeatures: options.runtimeFeatures ?? [LOCAL_HARNESS_CAPABILITY],
        }));
      }
      if (message.type === 'permissions_applied') ready = !message.error;
      if (message.type === 'run.init_ack') initializations.push(message);
      if (message.type === 'run.finished') finished.push(message);
      if (message.type === 'run.progress') progress.push(message);
    });
  });
  const agent = new Agent(f.config, { server: f.config.server, deviceId, token: 'test-only' }, () => {}, () => {}, undefined, options.harness ?? { harnesses: [] });
  // Simulate startup trust only on this mocked Agent. Never set the machine's
  // opt-in environment variable or invoke a native vendor adapter in these tests.
  Object.defineProperty(agent, 'nativeFullAccessOptedIn', { value: options.nativeStartupOptIn ?? false });
  const cleanup = Promise.withResolvers<void>();
  t.after(async () => {
    cleanup.resolve();
    await agent.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await f.cleanup();
  });
  const frame = (scopeKey = scopes[0]!): RunExecute => ({
    type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey, projectSlug: 'workspace', harness: 'codex',
    principal: { id: `runtime:${scopeKey}`, authorizationId: `runtime:${scopeKey}`, authorizationRevision: 1,
      devices: [deviceId], projects: ['workspace'], projectGrants: { [deviceId]: ['workspace'] }, scopes: ['read'] },
    useIsolatedWorktree: false, prompt: 'Inspect the project', maxTurns: 1, timeoutMs: 10000, readOnly: true, maintenance: false,
  });
  const send = (message: unknown) => connection!.send(JSON.stringify(message));
  agent.start();
  await waitFor(() => ready);
  return { agent, frame, send, scopes, finished, progress, hellos, initializations, cleanup, authorizations, f };
}

for (const optedIn of [false, true]) test(`the initial hello ${optedIn ? 'advertises' : 'withholds'} native capability with simulated local startup opt-in`, async t => {
  const h = await setup(t, { nativeStartupOptIn: optedIn });
  assert.ok(h.hellos[0]?.capabilities.includes(LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY));
  assert.equal(h.hellos[0]?.capabilities.includes(LOCAL_HARNESS_NATIVE_FULL_CAPABILITY), optedIn);
});

for (const admission of [
  { name: 'local startup opt-in', optedIn: false, features: nativeFeatures },
  { name: 'native capability negotiation', optedIn: true, features: [LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY] },
  { name: 'turn settings negotiation', optedIn: true, features: [LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY] },
  { name: 'new Server support', optedIn: true, features: [LOCAL_HARNESS_CAPABILITY] },
]) test(`a remote native request cannot bypass missing ${admission.name}`, async t => {
  const h = await setup(t, { nativeStartupOptIn: admission.optedIn, runtimeFeatures: admission.features, project: nativeProject });
  const execute = t.mock.method(h.agent['harness'], 'execute', async () => { throw new Error('Native admission must happen before execution'); });
  const frame = nativeFrame(h.frame());
  h.send(frame);
  const receipt = await waitFor(() => h.finished.find(message => message.eventId === frame.eventId));
  assert.equal(receipt.outcome, 'failed');
  assert.match(receipt.error ?? '', /local startup opt-in and negotiated Server support/);
  assert.equal(execute.mock.callCount(), 0);
});

test('native Agent admission checks the current exact binding and configured project policy', async t => {
  const h = await setup(t, { nativeStartupOptIn: true, runtimeFeatures: nativeFeatures, project: nativeProject });
  const frame = nativeFrame(h.frame());
  const effective = h.agent['assertHarness'](frame);
  assert.equal(effective.filesystemScope, 'project', 'ordinary runtime principals retain their normal path intersection');
  assert.equal(effective.filesystemPolicy.configuredScope, 'device', 'native admission uses the actual configured scope');
  const unavailable = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'native_full_unavailable';
  const frameCases: Array<[string, (candidate: RunExecute) => void]> = [
    ['readonly', candidate => { candidate.readOnly = true; }],
    ['maintenance', candidate => { candidate.maintenance = true; }],
    ['approval replay', candidate => { candidate.oneShotApprovedDigest = { cmdDigest: 'a'.repeat(64), expiresAt: Date.now() + 60000 }; }],
    ['required worktree', candidate => { candidate.principal.runtimeWorktreeOnly = true; }],
    ['restricted execution', candidate => { candidate.principal.unrestrictedExecution = false; }],
    ...(['write', 'execute', 'git'] as const).map(scope => [
      `missing ${scope} scope`, (candidate: RunExecute) => { candidate.principal.scopes = candidate.principal.scopes.filter(item => item !== scope); },
    ] as [string, (candidate: RunExecute) => void]),
  ];
  for (const [name, change] of frameCases) {
    const candidate = structuredClone(frame); change(candidate);
    assert.throws(() => h.agent['assertHarness'](candidate), unavailable, name);
  }
  const project = h.agent.config.projects[0]!;
  for (const change of [
    { readOnly: true }, { filesystemScope: 'project' as const }, { commandMode: 'allowlist' as const },
    { allowGitWrite: false }, { allowGitNetwork: false }, { allowGitPush: false }, { requireLinkedWorktree: true },
  ]) {
    const previous = { ...project };
    Object.assign(project, change);
    assert.throws(() => h.agent['assertHarness'](frame), unavailable, JSON.stringify(change));
    Object.assign(project, previous); delete project.requireLinkedWorktree;
  }
  for (const change of [
    { devices: [randomUUID()] }, { projects: ['different'] },
    { projectGrants: { [frame.principal.devices![0]!]: ['different'] } }, { authorizationRevision: 2 },
  ]) {
    assert.throws(() => h.agent['assertHarness']({ ...frame, principal: { ...frame.principal, ...change } }),
      error => error instanceof Error && 'code' in error && ['forbidden', 'authorization_revoked'].includes(String(error.code)));
  }
  assert.doesNotThrow(() => h.agent['assertHarness'](frame), 'failed attempts do not broaden or replace the active policy');
});

test('only an admitted explicit native turn forwards the flag and resumed turns retain their worktree', { timeout: 60000 }, async t => {
  const turns: HarnessTurnOptions[] = [], vendorId = randomUUID();
  const h = await setup(t, { nativeStartupOptIn: true, runtimeFeatures: nativeFeatures, project: nativeProject,
    harness: {
      harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
      runTurn: async options => {
        turns.push(options); options.onInitSession(vendorId);
        return { vendorSessionId: vendorId, finalText: 'Mocked native turn complete', deferred: false };
      },
    },
  });
  const exec = promisify(execFile);
  await exec('git', ['init', '-b', 'main'], { cwd: h.f.root, windowsHide: true });
  await exec('git', ['-c', 'user.name=Runner test', '-c', 'user.email=runner@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { cwd: h.f.root, windowsHide: true });
  const first = { ...nativeFrame(h.frame()), useIsolatedWorktree: true, timeoutMs: 30000 };
  h.send(first);
  const firstReceipt = await waitFor(() => h.finished.find(message => message.eventId === first.eventId), 30000);
  assert.equal(firstReceipt.outcome, 'completed', firstReceipt.error);
  assert.equal(turns[0]?.nativeFullAccess, true);
  assert.notEqual(turns[0]?.worktreePath, h.f.root, 'native mode preserves the independently selected isolated workspace');
  const initialized = h.initializations.find(message => message.eventId === first.eventId)!;
  const resumed: RunExecute = { ...first, eventId: randomUUID(), vendorSessionId: vendorId,
    worktreePath: initialized.worktreePath, branchName: initialized.branchName, useIsolatedWorktree: false };
  h.send(resumed);
  const resumedReceipt = await waitFor(() => h.finished.find(message => message.eventId === resumed.eventId), 30000);
  assert.equal(resumedReceipt.outcome, 'completed', resumedReceipt.error);
  assert.equal(turns[1]?.nativeFullAccess, true);
  assert.equal(turns[1]?.worktreePath, turns[0]?.worktreePath, 'continuation uses the registered cwd despite a changed new-session preference');
  const legacy: RunExecute = { ...resumed, eventId: randomUUID(), access: 'full' };
  h.send(legacy);
  const legacyReceipt = await waitFor(() => h.finished.find(message => message.eventId === legacy.eventId), 30000);
  assert.equal(legacyReceipt.outcome, 'completed', legacyReceipt.error);
  assert.equal(Object.hasOwn(turns[2]!, 'nativeFullAccess'), false, 'legacy full does not inherit native access from the previous turn');
  assert.equal(turns[2]?.worktreePath, turns[0]?.worktreePath);
});

test('HarnessRuntime refuses invalid native frames before discovery even when its caller passes admission', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const project = { ...f.config.projects[0]!, ...nativeProject };
  const frame: RunExecute = {
    type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:workspace', projectSlug: project.id, harness: 'codex', access: 'native_full',
    principal: { id: 'runtime:runner:workspace', scopes: ['read', 'write', 'execute', 'git'], unrestrictedExecution: true },
    useIsolatedWorktree: false, prompt: 'Mocked native admission', maxTurns: 1, timeoutMs: 10000, readOnly: false, maintenance: false,
  };
  const runtime = new HarnessRuntime(f.config, () => project, {
    harnesses: [], runTurn: async () => { throw new Error('An invalid frame must never reach an adapter'); },
  });
  const discovery = t.mock.method(runtime, 'installed');
  const cases: Array<[string, Partial<RunExecute>, Partial<ProjectConfig>, boolean]> = [
    ['missing Runner admission', {}, {}, false],
    ['readonly', { readOnly: true }, {}, true],
    ['maintenance', { maintenance: true }, {}, true],
    ['approval replay', { oneShotApprovedDigest: { cmdDigest: 'a'.repeat(64), expiresAt: Date.now() + 60000 } }, {}, true],
    ['required worktree', { principal: { ...frame.principal, runtimeWorktreeOnly: true } }, {}, true],
    ['missing write scope', { principal: { ...frame.principal, scopes: ['read', 'execute', 'git'] } }, {}, true],
    ['restricted execution', { principal: { ...frame.principal, unrestrictedExecution: false } }, {}, true],
    ['read-only project', {}, { readOnly: true }, true],
    ['project paths', {}, { filesystemScope: 'project' }, true],
    ['allowlisted commands', {}, { commandMode: 'allowlist' }, true],
    ['missing Git write grant', {}, { allowGitWrite: false }, true],
    ['missing Git network grant', {}, { allowGitNetwork: false }, true],
    ['missing Git push grant', {}, { allowGitPush: false }, true],
    ['required linked worktree', {}, { requireLinkedWorktree: true }, true],
    ['wrong project', {}, { id: 'different' }, true],
  ];
  for (const [name, frameChanges, projectChanges, admitted] of cases) {
    const previous = { ...project }; Object.assign(project, projectChanges);
    const receipt = await runtime.execute({ ...frame, ...frameChanges }, () => {}, new AbortController().signal, false, admitted);
    assert.equal(receipt.outcome, 'failed', name);
    assert.match(receipt.error ?? '', /Native full access/, name);
    Object.assign(project, previous); delete (project as ProjectConfig).requireLinkedWorktree;
  }
  assert.equal(discovery.mock.callCount(), 0);
});

test('default, worktree, readonly and legacy full turns retain the ordinary approval gate without a native flag', { timeout: 45000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  const modes = [undefined, 'worktree', 'readonly', 'full'] as const;
  const turns: HarnessTurnOptions[] = [], requests: RunnerToServerMsg[] = [];
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, {
    harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
    runTurn: async options => {
      turns.push(options);
      assert.equal(Object.hasOwn(options, 'nativeFullAccess'), false);
      assert.equal(await options.onApprovalGate('Edit', { file_path: 'example.txt', old_string: 'before', new_string: 'after' }), 'deny');
      assert.equal(await options.onApprovalGate('Read', { file_path: path.join(f.outside, 'private.txt') }), 'deny');
      return { vendorSessionId: randomUUID(), finalText: 'Ordinary gated turn', deferred: false };
    },
  });
  for (const access of modes) {
    const frame: RunExecute = {
      type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:workspace', projectSlug: 'workspace', harness: 'codex',
      ...(access ? { access } : {}), principal: { id: 'runtime:runner:workspace', scopes: ['read', 'write'] },
      useIsolatedWorktree: false, prompt: 'Ordinary turn', maxTurns: 1, timeoutMs: 10000, readOnly: access === 'readonly', maintenance: false,
    };
    const receipt = await runtime.execute(Object.assign(frame, { nativeFullAccess: true }), message => {
      if (message.type === 'run.bridge_request') {
        requests.push(message);
        runtime.respond({ type: 'run.bridge_response', requestId: message.requestId, ok: true, decision: 'deny' });
      }
    }, new AbortController().signal, false, true);
    assert.equal(receipt.outcome, 'completed', receipt.error);
  }
  assert.equal(turns.length, modes.length);
  assert.equal(requests.length, 3, 'writable ordinary modes still request approval while readonly denies locally');
});

test('native runtime admission is rechecked before publishing a late result after the project narrows', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  const project = { ...f.config.projects[0]!, ...nativeProject } as ProjectConfig;
  let started = false;
  const runtime = new HarnessRuntime(f.config, () => project, {
    harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
    runTurn: async options => {
      assert.equal(options.nativeFullAccess, true); started = true;
      project.allowGitPush = false;
      return { vendorSessionId: randomUUID(), finalText: 'Late result withheld', deferred: false };
    },
  });
  const receipt = await runtime.execute({
    type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:workspace', projectSlug: 'workspace', harness: 'codex', access: 'native_full',
    principal: { id: 'runtime:runner:workspace', scopes: ['read', 'write', 'execute', 'git'], unrestrictedExecution: true },
    useIsolatedWorktree: false, prompt: 'Mocked native result', maxTurns: 1, timeoutMs: 10000, readOnly: false, maintenance: false,
  }, () => {}, new AbortController().signal, false, true);
  assert.ok(started);
  assert.equal(receipt.outcome, 'failed');
  assert.match(receipt.error ?? '', /Native full access/);
  assert.equal(receipt.finalText, '');
});

test('workspace metrics reject partial, negative, overflow and arbitrary provider fields', () => {
  const receipt = { type: 'run.finished', eventId: randomUUID(), sessionId: randomUUID(), finalText: '', outcome: 'completed' };
  const adapter = { kind: 'adapter', adapterMs: 760, promptBytes: 1024 };
  const valid = (workMetrics: unknown) => runFinishedSchema.safeParse({ ...receipt, workMetrics }).success;
  assert.ok(valid(undefined) && valid({ kind: 'runner' }) && valid(adapter));
  assert.ok(valid({ ...adapter, usage: { inputTokens: 0, outputTokens: 0 } }));
  for (const usage of [{ inputTokens: -1, outputTokens: 5 }, { inputTokens: 5 }, { inputTokens: 1.5, outputTokens: 1 },
    { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }, { inputTokens: 1, outputTokens: 2, privateData: 'ignore me' }]) {
    assert.equal(valid({ ...adapter, usage }), false);
  }
  assert.equal(valid({ ...adapter, kind: 'runner' }), false);
  assert.equal(valid({ ...adapter, promptBytes: 131073 }), false);
});

test('only terminal workspace failures may report a closed category, never arbitrary messages or a conflicting repair', () => {
  const receipt = { type: 'run.finished', eventId: randomUUID(), sessionId: randomUUID(), finalText: '', outcome: 'failed', workFailure: 'network' };
  assert.equal(runFinishedSchema.safeParse(receipt).success, true);
  for (const changes of [{ workFailure: 'untrusted message' }, { outcome: 'completed' }, { outcome: 'deferred' }, { workConflict: { paths: [] } }]) {
    assert.equal(runFinishedSchema.safeParse({ ...receipt, ...changes }).success, false);
  }
});

test('failover receipts require a matching terminal failure and execution phase', () => {
  const receipt = { type: 'run.finished', eventId: randomUUID(), sessionId: randomUUID(), finalText: '', outcome: 'failed',
    workFailure: 'engine_unavailable', workRetrySafety: 'not_started', workMetrics: { kind: 'runner' } };
  const planner = { ...receipt, workFailure: 'network', workRetrySafety: 'unchanged_plan', workMetrics: { kind: 'adapter', adapterMs: 20, promptBytes: 100 } };
  assert.ok(runFinishedSchema.safeParse(receipt).success); assert.ok(runFinishedSchema.safeParse(planner).success);
  for (const extra of [{ workMetrics: undefined }, { outcome: 'cancelled' }, { workFailure: 'timeout' }, { finalText: 'retry me' },
    { diffStat: 'changed' }, { memoryIndex: 'edited' }, { workRetrySafety: 'maybe' }]) {
    for (const valid of [receipt, planner]) assert.equal(runFinishedSchema.safeParse({ ...valid, ...extra }).success, false);
  }
  assert.equal(runFinishedSchema.safeParse({ ...receipt, vendorSessionId: 'existing' }).success, false);
  assert.equal(runFinishedSchema.safeParse({ ...planner, workMetrics: receipt.workMetrics }).success, false);
});

for (const enabled of [false, true]) test(`workspace failure categories follow Server negotiation (${enabled}) without exposing provider messages`, { timeout: 45000 }, async t => {
  const h = await setup(t, {
    runtimeFeatures: [LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, ...(enabled ? [LOCAL_WORKSPACE_FAILURE_CAPABILITY] : [])],
    harness: { harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }], runTurn: async options => {
      options.onFailureCategory?.('authentication');
      throw new Error('private-provider-body-never-forward');
    } },
  });
  const git = (args: string[]) => promisify(execFile)('git', args, { cwd: h.f.root, windowsHide: true });
  await git(['init', '-b', 'main', '--template=']);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'fixture']);
  const frame = h.frame();
  h.send({ ...frame, principal: { ...frame.principal, scopes: ['read', 'git', 'write'] }, useIsolatedWorktree: true, readOnly: false, timeoutMs: 30000,
    work: { workId: randomUUID(), revision: 1, taskId: 'build', executionId: frame.eventId, ownerSessionId: frame.sessionId } });
  const receipt = await waitFor(() => h.finished.find(message => message.eventId === frame.eventId), 30000);
  assert.equal(receipt.outcome, 'failed');
  assert.equal(receipt.workFailure, enabled ? 'authentication' : undefined);
  assert.equal(Object.hasOwn(receipt, 'workMetrics'), false);
  assert.doesNotMatch(JSON.stringify(receipt), /private-provider-body/);
});

for (const enabled of [false, true]) test(`workspace metrics follow Server negotiation (${enabled}) and never report partial failed-turn tokens`, { timeout: 45000 }, async t => {
  const h = await setup(t, {
    runtimeFeatures: [LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, ...(enabled ? [LOCAL_WORKSPACE_METRICS_CAPABILITY] : [])],
    harness: { harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }], runTurn: async options => {
      options.onUsage?.({ inputTokens: 12, outputTokens: 4 });
      throw new Error('Interrupted adapter fixture');
    } },
  });
  const git = (args: string[]) => promisify(execFile)('git', args, { cwd: h.f.root, windowsHide: true });
  await git(['init', '-b', 'main', '--template=']);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'fixture']);
  const frame = h.frame();
  h.send({ ...frame, principal: { ...frame.principal, scopes: ['read', 'git', 'write'] }, useIsolatedWorktree: true, readOnly: false, timeoutMs: 30000,
    work: { workId: randomUUID(), revision: 1, taskId: 'build', executionId: frame.eventId, ownerSessionId: frame.sessionId } });
  const receipt = await waitFor(() => h.finished.find(message => message.eventId === frame.eventId), 30000);
  assert.match(receipt.error ?? '', /Interrupted adapter fixture/);
  assert.equal(Object.hasOwn(receipt, 'workMetrics'), enabled);
  if (enabled) {
    assert.equal(receipt.workMetrics?.kind, 'adapter');
    assert.equal(Object.hasOwn(receipt.workMetrics!, 'usage'), false);
  }
});

for (const reportModel of [false, true]) test(`the Runner ${reportModel ? 'reports' : 'withholds'} detected models when the Server ${reportModel ? 'advertises' : 'omits'} the model capability`, { timeout: 45000 }, async t => {
  const vendorId = randomUUID(), detectedModel = 'gpt-5.4-mini', finalModel = 'gpt-5.4';
  const h = await setup(t, {
    runtimeFeatures: [LOCAL_HARNESS_CAPABILITY, ...(reportModel ? [LOCAL_HARNESS_MODEL_CAPABILITY] : [])],
    harness: {
      harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
      runTurn: async options => {
        options.onInitSession(vendorId);
        options.onProgress('Inspecting the project');
        options.onModel?.(detectedModel);
        return { vendorSessionId: vendorId, finalText: 'Inspection complete', deferred: false, model: finalModel };
      },
    },
  });
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: h.f.root, windowsHide: true });
  const frame = { ...h.frame(), timeoutMs: 30000 };
  h.send(frame);
  const receipt = await waitFor(() => h.finished.find(message => message.eventId === frame.eventId), 30000);
  assert.equal(receipt.outcome, 'completed', receipt.error);
  assert.equal(receipt.vendorSessionId, vendorId);
  assert.ok(h.progress.some(message => message.summary === 'Inspecting the project'), 'ordinary summaries still reach the Server');
  assert.ok(h.progress.every(message => message.eventId === frame.eventId && message.sessionId === frame.sessionId));
  const models = h.progress.filter(message => Object.hasOwn(message, 'model'));
  assert.deepEqual(models.map(message => message.model), reportModel ? [detectedModel, finalModel] : []);
  assert.ok(models.every(message => message.summary === ''), 'model updates may omit a new summary');
});

test('a negotiated model update persists on the Server session and is visible through run inspection', { timeout: 45000 }, async t => {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const db = path.join(f.directory, 'server.sqlite'), model = 'gpt-5.4', vendorId = randomUUID();
  const finish = Promise.withResolvers<void>();
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db, password: 'model-lifecycle-test-password',
    sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1,
    runtime: loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true' }, db) });
  const deviceId = randomUUID(), token = secret();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'Model Runner', tokenHash: hash(token), revoked: false,
    paused: false, projects: [], platform: '', lastSeen: 0, created: Date.now() });
  setDeviceProjects(relay.store, deviceId, f.config);
  const scope = relay.runtime.store.upsertScope({ scopeKey: `${deviceId}:workspace`, deviceId, projectId: 'workspace', enabled: true,
    allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: false, createdAt: 1, updatedAt: 1,
    rootHash: hash(f.root), permissionRevision: 0 });
  f.config.server = base;
  const agent = new Agent(f.config, { server: base, deviceId, token }, () => {}, () => {}, undefined, {
    harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
    runTurn: async options => {
      options.onInitSession(vendorId);
      options.onProgress('Inspecting the project');
      options.onModel?.(model);
      await finish.promise;
      return { vendorSessionId: vendorId, finalText: 'Inspection complete', deferred: false, model };
    },
  });
  t.after(async () => { finish.resolve(); await relay.close(); await agent.close(); await f.cleanup(); });
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  await relay.listen(); agent.start();
  const welcomes: Array<{ runtimeFeatures?: string[] }> = [];
  agent['socket']!.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === 'welcome') welcomes.push(message);
  });
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  assert.ok(welcomes[0]?.runtimeFeatures?.includes(LOCAL_HARNESS_CAPABILITY));
  assert.ok(welcomes[0]?.runtimeFeatures?.includes(LOCAL_HARNESS_MODEL_CAPABILITY));
  const event = relay.runtime.submit(scope.scopeKey, 'Inspect the project', { payload: { harness: 'codex', isolatedWorktree: false } }).event;
  const session = await waitFor(() => relay.runtime.store.listSessions(scope.scopeKey).find(item => item.model === model), 30000);
  assert.equal(relay.runtime.store.getSession(session.id)?.model, model);
  assert.equal(session.status, 'running');
  assert.equal(session.lastSummary, 'Inspecting the project', 'a model-only update preserves the last summary');
  assert.equal(session.vendorSessionId, vendorId);
  const principal = relay.runtime.principal(scope);
  assert.equal(relay.runtime.inspectRuns(principal, { run_id: event.id }).sessions[0]?.model, model);
  assert.equal(relay.runtime.inspectRuns(principal, { scope_key: scope.scopeKey }).sessions[0]?.model, model);
  finish.resolve();
  await waitFor(() => relay.runtime.store.getEvent(event.id)?.status === 'done', 30000);
  assert.equal(relay.runtime.store.getSession(session.id)?.model, model, 'finishing a turn preserves its model');
  assert.equal(relay.runtime.inspectRuns(principal, { run_id: session.id }).sessions[0]?.model, model);
});

test('a cancelled scope waits for CLI cleanup before its next turn while other scopes remain runnable', async t => {
  const h = await setup(t), first = h.frame(), next = h.frame(), independent = h.frame(h.scopes[1]);
  const started: string[] = [], cleaning = Promise.withResolvers<void>();
  // Keep transport and admission real; simulate the time needed to reap a CLI tree.
  t.mock.method(h.agent['harness'], 'execute', async (frame, _send, signal) => {
    started.push(frame.eventId);
    if (frame.eventId === first.eventId) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      cleaning.resolve();
      await h.cleanup.promise;
    }
    return { type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId,
      outcome: signal.aborted ? 'cancelled' : 'completed', finalText: '' };
  });
  h.send(first);
  await waitFor(() => started.includes(first.eventId));
  h.send({ type: 'run.cancel', eventId: first.eventId, reason: 'Cancel this turn' });
  await cleaning.promise;
  h.send(next);
  h.send(independent);
  await waitFor(() => h.finished.some(frame => frame.eventId === independent.eventId));
  assert.deepEqual(started, [first.eventId, independent.eventId]);
  h.cleanup.resolve();
  await waitFor(() => h.finished.some(frame => frame.eventId === next.eventId));
  assert.deepEqual(started, [first.eventId, independent.eventId, next.eventId]);
});

test('a queued local turn cannot start after its runtime authorization is revoked', async t => {
  const h = await setup(t), first = h.frame(), next = h.frame(), independent = h.frame(h.scopes[1]);
  const started: string[] = [], cleaning = Promise.withResolvers<void>();
  t.mock.method(h.agent['harness'], 'execute', async (frame, _send, signal) => {
    started.push(frame.eventId);
    if (frame.eventId === first.eventId) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      cleaning.resolve();
      await h.cleanup.promise;
    }
    return { type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId,
      outcome: signal.aborted ? 'cancelled' : 'completed', finalText: '' };
  });
  h.send(first);
  await waitFor(() => started.includes(first.eventId));
  h.send({ type: 'run.cancel', eventId: first.eventId, reason: 'Cancel this turn' });
  await cleaning.promise;
  h.send(next);
  h.send({ type: 'runtime_authorizations', authorizations: [h.authorizations[1]] });
  h.send(independent);
  await waitFor(() => h.finished.some(frame => frame.eventId === independent.eventId));
  h.cleanup.resolve();
  const receipt = await waitFor(() => h.finished.find(frame => frame.eventId === next.eventId));
  assert.equal(receipt.outcome, 'cancelled');
  assert.deepEqual(started, [first.eventId, independent.eventId]);
});

test('the source Runner launches its actual MCP bridge from a project without node_modules', async t => {
  const f = await fixture(), eventId = randomUUID(), sessionId = randomUUID(), scopeKey = 'source:project';
  const bridge = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async () => ({ ok: true }) });
  const launch = localBridgeLaunch();
  const child = spawn(process.execPath, launch.bridgeArgs, { cwd: f.root, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HA_RUNNER_IPC_PATH: bridge.ipcPath,
      HA_RUNNER_IPC_TOKEN: bridge.token, HA_EVENT_ID: eventId, HA_SESSION_ID: sessionId, HA_SCOPE_KEY: scopeKey } });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  const timeout = setTimeout(() => child.kill(), 10000);
  t.after(async () => {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill();
    await exited.catch(() => {});
    await bridge.close();
    await f.cleanup();
  });
  child.stdin.end([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'source-test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(frame => JSON.stringify(frame)).join('\n') + '\n');
  assert.equal(await exited, 0, stderr);
  const responses = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses.find(response => response.id === 1)?.result.serverInfo.name, 'ha_bridge');
  assert.equal(responses.find(response => response.id === 2)?.result.tools.length, 4);
});

for (const reason of ['cancelled', 'revoked'] as const) test(`a late CLI result cannot update maintenance memory after being ${reason}`, async t => {
  const f = await fixture(), controller = new AbortController(), vendorId = randomUUID();
  const initialIndex = '# Preserve the existing memory\n';
  let authorized = true;
  t.after(() => f.cleanup());
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  const runtime = new HarnessRuntime(f.config, () => {
    if (!authorized) throw new Error('Runtime authorization was revoked');
    return f.config.projects[0]!;
  }, {
    harnesses: [{ kind: 'codex', executablePath: process.execPath, version: 'test' }],
    runTurn: async options => {
      options.onInitSession(vendorId);
      if (reason === 'cancelled') controller.abort(new Error('Cancelled before the final result arrived'));
      else authorized = false;
      return { vendorSessionId: vendorId, finalText: JSON.stringify({ homeagentMemory: '# This late proposal must be discarded\n' }), deferred: false };
    },
  });
  const receipt = await runtime.execute({
    type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:workspace',
    projectSlug: 'workspace', harness: 'codex', principal: { id: 'runtime:runner:workspace', scopes: ['read'] },
    useIsolatedWorktree: false, prompt: 'Review memory', memoryIndex: initialIndex,
    maxTurns: 1, timeoutMs: 10000, readOnly: true, maintenance: true,
  }, () => {}, controller.signal);
  assert.equal(receipt.outcome, reason === 'cancelled' ? 'cancelled' : 'failed');
  assert.equal(receipt.vendorSessionId, vendorId, 'the saved native pointer survives cancellation');
  assert.equal(receipt.finalText, '', 'late model output must not be published');
  assert.equal(await readFile(path.join(f.root, '.homeagent', 'MEMORY.md'), 'utf8'), initialIndex);
});

test('model catalogs reuse resolved engine metadata and cache concurrent queries across runtimes', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const probe = path.join(f.directory, 'catalog.mjs'), log = path.join(f.directory, 'catalog-queries.txt');
  await writeFile(probe, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, 'query\\n');\nconsole.log('provider model context max-out thinking images\\nfixture example 128k 8k yes yes');\n`);
  const harnesses: InstalledHarnessInfo[] = [{ kind: 'pi', executablePath: process.execPath, nodeScriptPath: probe, version: 'fixture' }];
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, { harnesses });
  const another = new HarnessRuntime(f.config, () => f.config.projects[0]!, { harnesses });
  const discovery = t.mock.method(runtime, 'installed', async () => { throw new Error('Resolved metadata must bypass discovery'); });
  const [first, second] = await Promise.all([runtime.listModels('pi', harnesses), runtime.listModels('pi', harnesses)]);
  assert.equal(first, second, 'concurrent catalog calls share the cached result');
  assert.equal(await another.listModels('pi', harnesses), first, 'another runtime reuses the same engine metadata');
  assert.equal(first[0]?.id, 'fixture/example');
  assert.equal(discovery.mock.callCount(), 0);
  assert.equal(await readFile(log, 'utf8'), 'query\n');
});

test('installed harness discovery retries after a failure instead of caching its rejection', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const failure = new Error('Temporary harness directory access failure');
  const harnesses: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  let calls = 0;
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, {
    discover: async () => {
      if (++calls === 1) throw failure;
      return harnesses;
    },
  });
  await assert.rejects(runtime.installed(), error => error === failure);
  assert.equal(calls, 1);
  assert.equal(await runtime.installed(), harnesses);
  assert.equal(calls, 2, 'retry invokes discovery again');
});

test('successful harness discovery stays cached across runtime instances', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const harnesses: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  let calls = 0;
  const discover = async () => { calls++; return harnesses; };
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  assert.equal(await runtime.installed(), harnesses);
  assert.equal(await runtime.installed(), harnesses);
  const another = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  assert.equal(await another.installed(), harnesses);
  assert.equal(calls, 1, 'a successful discovery is not repeated');
});

test('concurrent installed calls share one in-flight harness discovery', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const harnesses: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  const pending = Promise.withResolvers<InstalledHarnessInfo[]>();
  let calls = 0;
  const discover = () => { calls++; return pending.promise; };
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  const another = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  const first = runtime.installed(), second = runtime.installed(), third = another.installed();
  assert.equal(calls, 1, 'all concurrent callers use the same pending discovery');
  pending.resolve(harnesses);
  for (const result of await Promise.all([first, second, third])) assert.equal(result, harnesses);
  assert.equal(await another.installed(), harnesses);
  assert.equal(calls, 1);
});

test('a failed shared discovery rejects every caller and permits a shared successful retry', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const failure = new Error('Temporary PATH probe failure');
  const harnesses: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  const pending = Promise.withResolvers<InstalledHarnessInfo[]>();
  let calls = 0;
  const discover = () => ++calls === 1 ? pending.promise : Promise.resolve(harnesses);
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  const another = new HarnessRuntime(f.config, () => f.config.projects[0]!, { discover });
  const first = runtime.installed(), second = another.installed();
  const rejections = Promise.all([
    assert.rejects(first, error => error === failure),
    assert.rejects(second, error => error === failure),
  ]);
  assert.equal(calls, 1);
  pending.reject(failure);
  await rejections;
  for (const result of await Promise.all([runtime.installed(), another.installed()])) assert.equal(result, harnesses);
  assert.equal(await runtime.installed(), harnesses);
  assert.equal(calls, 2, 'the successful retry remains cached');
});

test('a synchronous discovery failure rejects its caller without preventing a retry', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const failure = new Error('Synchronous discovery failure');
  const harnesses: InstalledHarnessInfo[] = [];
  let calls = 0;
  const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, {
    discover: () => {
      if (++calls === 1) throw failure;
      return Promise.resolve(harnesses);
    },
  });
  await assert.rejects(runtime.installed(), error => error === failure);
  assert.equal(await runtime.installed(), harnesses);
  assert.equal(await runtime.installed(), harnesses);
  assert.equal(calls, 2);
});

test('distinct injected discovery functions cannot pollute each other\'s cache entries', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const firstHarnesses: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'first' }];
  const secondHarnesses: InstalledHarnessInfo[] = [{ kind: 'claude', executablePath: process.execPath, version: 'second' }];
  const failure = new Error('Only the second discovery fails');
  let firstCalls = 0, secondCalls = 0;
  const first = new HarnessRuntime(f.config, () => f.config.projects[0]!, {
    discover: async () => { firstCalls++; return firstHarnesses; },
  });
  const second = new HarnessRuntime(f.config, () => f.config.projects[0]!, {
    discover: async () => {
      if (++secondCalls === 1) throw failure;
      return secondHarnesses;
    },
  });
  assert.equal(await first.installed(), firstHarnesses);
  await assert.rejects(second.installed(), error => error === failure);
  assert.equal(await first.installed(), firstHarnesses, 'another injection\'s rejection cannot evict this success');
  assert.equal(await second.installed(), secondHarnesses);
  assert.equal(await first.installed(), firstHarnesses, 'another injection\'s success cannot replace this result');
  assert.deepEqual([firstCalls, secondCalls], [1, 2]);
});

test('explicit harness lists bypass discovery, including an empty list', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const overrides: InstalledHarnessInfo[][] = [[], [{ kind: 'codex', executablePath: process.execPath, version: 'test' }]];
  let calls = 0;
  const discover = async (): Promise<InstalledHarnessInfo[]> => { calls++; throw new Error('Discovery must be bypassed'); };
  for (const harnesses of overrides) {
    const runtime = new HarnessRuntime(f.config, () => f.config.projects[0]!, { harnesses, discover });
    assert.equal(await runtime.installed(), harnesses);
    assert.equal(await runtime.installed(), harnesses);
  }
  assert.equal(calls, 0);
});
