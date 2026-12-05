import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Agent } from '../src/runner/agent.js';
import { HarnessRuntime, localBridgeLaunch, type HarnessRuntimeOptions } from '../src/runner/harness-runtime.js';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import { RUNNER_PROTOCOL } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_MODEL_CAPABILITY, type InstalledHarnessInfo, type RunExecute, type RunFinished, type RunnerToServerMsg } from '../src/shared/protocol-v2.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, secret, type Device } from '../src/server/store.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

async function setup(t: TestContext, options: { runtimeFeatures?: string[]; harness?: HarnessRuntimeOptions } = {}) {
  const f = await fixture(), deviceId = randomUUID();
  const projects = structuredClone(f.config.projects);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/runner' });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  f.config.server = `http://127.0.0.1:${port}`;
  const scopes = [`${deviceId}:primary`, `${deviceId}:independent`];
  const authorizations = scopes.map(scope => ({ id: `runtime:${scope}`, revision: 1 }));
  const finished: RunFinished[] = [], progress: Array<Extract<RunnerToServerMsg, { type: 'run.progress' }>> = [];
  let connection: WebSocket | undefined, ready = false;
  server.on('connection', socket => {
    connection = socket;
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'hello') socket.send(JSON.stringify({
        type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId,
        permissions: { revision: 1, projects, fallbackProjects: projects, expiresAt: null },
        authorizations, runtimeFeatures: options.runtimeFeatures ?? [LOCAL_HARNESS_CAPABILITY],
      }));
      if (message.type === 'permissions_applied') ready = !message.error;
      if (message.type === 'run.finished') finished.push(message);
      if (message.type === 'run.progress') progress.push(message);
    });
  });
  const agent = new Agent(f.config, { server: f.config.server, deviceId, token: 'test-only' }, () => {}, () => {}, undefined, options.harness ?? { harnesses: [] });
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
  return { agent, frame, send, scopes, finished, progress, cleanup, authorizations, f };
}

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
