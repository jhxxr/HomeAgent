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
import { HarnessRuntime, localBridgeLaunch } from '../src/runner/harness-runtime.js';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import { RUNNER_PROTOCOL } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, type RunExecute, type RunFinished } from '../src/shared/protocol-v2.js';
import { fixture, waitFor } from './helpers.js';

async function setup(t: TestContext) {
  const f = await fixture(), deviceId = randomUUID();
  const projects = structuredClone(f.config.projects);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/runner' });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  f.config.server = `http://127.0.0.1:${port}`;
  const scopes = [`${deviceId}:primary`, `${deviceId}:independent`];
  const authorizations = scopes.map(scope => ({ id: `runtime:${scope}`, revision: 1 }));
  const finished: RunFinished[] = [];
  let connection: WebSocket | undefined, ready = false;
  server.on('connection', socket => {
    connection = socket;
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'hello') socket.send(JSON.stringify({
        type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId,
        permissions: { revision: 1, projects, fallbackProjects: projects, expiresAt: null },
        authorizations, runtimeFeatures: [LOCAL_HARNESS_CAPABILITY],
      }));
      if (message.type === 'permissions_applied') ready = !message.error;
      if (message.type === 'run.finished') finished.push(message);
    });
  });
  const agent = new Agent(f.config, { server: f.config.server, deviceId, token: 'test-only' }, () => {}, () => {}, undefined, { harnesses: [] });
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
  return { agent, frame, send, scopes, finished, cleanup, authorizations };
}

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
