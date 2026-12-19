import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import type { BridgeAction } from '../src/shared/protocol-v2.js';

const scopeKey = 'runner:test-project';
type Reply = { jsonrpc: string; id: string | number | null; result?: any; error?: { code: number; message: string } };

function rpcProcess(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/runner/harnesses/ha-local-bridge.ts'], {
    cwd: process.cwd(), env: { ...process.env, ...env }, shell: false, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  const pending: Array<{ resolve(value: Reply): void; reject(error: Error): void; timer: NodeJS.Timeout }> = [];
  const queued: Reply[] = [];
  lines.on('line', line => {
    let parsed: Reply;
    try { parsed = JSON.parse(line) as Reply; }
    catch { child.kill(); throw new Error(`MCP stdout was not JSON: ${line}`); }
    const next = pending.shift();
    if (next) { clearTimeout(next.timer); next.resolve(parsed); } else queued.push(parsed);
  });
  child.once('exit', code => {
    while (pending.length) {
      const next = pending.shift()!;
      clearTimeout(next.timer);
      next.reject(new Error(`Bridge process exited (${code})`));
    }
  });
  const nextReply = () => new Promise<Reply>((resolve, reject) => {
    if (queued.length) { resolve(queued.shift()!); return; }
    const timer = setTimeout(() => reject(new Error('Timed out waiting for bridge MCP response')), 5_000);
    pending.push({ resolve, reject, timer });
  });
  return {
    child,
    nextReply,
    async send(value: unknown) {
      child.stdin.write(`${JSON.stringify(value)}\n`);
      return nextReply();
    },
    async close() {
      lines.close();
      if (child.exitCode === null) child.kill();
      await new Promise<void>(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', () => resolve()); });
    },
  };
}

function rawIpc(ipcPath: string, payload: unknown) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = net.createConnection(ipcPath);
    socket.setTimeout(15_000, () => socket.destroy(new Error('IPC response timeout')));
    let data = '';
    socket.once('error', reject);
    socket.once('close', () => { if (!data.includes('\n')) reject(new Error('IPC closed before its response')); });
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.includes('\n')) {
        socket.destroy();
        try { resolve(JSON.parse(data.slice(0, data.indexOf('\n'))) as Record<string, unknown>); }
        catch (error) { reject(error); }
      }
    });
    socket.once('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
  });
}

test('local IPC binds token, event, session, scope, and strict action schema before dispatch', async t => {
  const actions: BridgeAction[] = [];
  const eventId = randomUUID(), sessionId = randomUUID();
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async action => { actions.push(action); return { ok: true, decision: 'allow' }; } });
  t.after(() => ipc.close());

  const base = { token: ipc.token, eventId, sessionId, scopeKey, action: { kind: 'set_followup', delaySec: 60, prompt: 'check tests' } };
  assert.deepEqual(await rawIpc(ipc.ipcPath, base), { ok: true, decision: 'allow' });
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], { kind: 'set_followup', delaySec: 60, prompt: 'check tests' });

  for (const attack of [
    { ...base, token: '0'.repeat(64) },
    { ...base, eventId: randomUUID() },
    { ...base, sessionId: randomUUID() },
    { ...base, scopeKey: 'runner:other-project' },
    { ...base, action: { ...base.action, extra: true } },
    { ...base, action: { kind: 'set_followup', delaySec: 1, prompt: 'too soon' } },
  ]) {
    const reply = await rawIpc(ipc.ipcPath, attack);
    assert.equal(reply.ok, false);
    assert.equal(reply.decision, 'deny');
  }
  assert.equal(actions.length, 1, 'unauthorized/malformed requests must never invoke the action handler');
});

test('local IPC waits through the approval window and removes its socket on close', async t => {
  const eventId = randomUUID(), sessionId = randomUUID();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const ipc = await createLocalIpc({
    eventId, sessionId, scopeKey,
    onAction: async () => { entered(); await new Promise(resolve => setTimeout(resolve, 5_200)); return { ok: true, decision: 'defer', message: 'Human approval is pending.' }; },
  });
  const request = rawIpc(ipc.ipcPath, { token: ipc.token, eventId, sessionId, scopeKey, action: { kind: 'ask_permission', toolName: 'shell', toolArgs: {}, riskReason: 'Needs approval' } });
  await started;
  assert.deepEqual(await request, { ok: true, decision: 'defer', message: 'Human approval is pending.' });
  await ipc.close();
  if (process.platform !== 'win32') {
    await assert.rejects(import('node:fs/promises').then(fs => fs.lstat(ipc.ipcPath)), { code: 'ENOENT' });
  }
  t.after(() => ipc.close());
});

test('MCP stdio implements initialize, notifications, tool listing/calls, schema errors, and unknown routes', async t => {
  const actions: BridgeAction[] = [];
  let permissionDecision: 'allow' | 'deny' | 'defer' = 'allow';
  const eventId = randomUUID(), sessionId = randomUUID();
  const ipc = await createLocalIpc({
    eventId, sessionId, scopeKey,
    onAction: async action => {
      actions.push(action);
      if (action.kind === 'ask_permission') return {
        ok: true, decision: permissionDecision,
        ...(permissionDecision === 'defer' ? { message: 'Approval request 42 is waiting.' } : {}),
      };
      return { ok: true };
    },
  });
  t.after(() => ipc.close());
  const bridge = rpcProcess({
    HA_RUNNER_IPC_PATH: ipc.ipcPath, HA_RUNNER_IPC_TOKEN: ipc.token,
    HA_EVENT_ID: eventId, HA_SESSION_ID: sessionId, HA_SCOPE_KEY: scopeKey,
  });
  t.after(() => bridge.close());

  const initialized = await bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(initialized.result.protocolVersion, '2025-03-26');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  bridge.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), [
    'ha_set_followup', 'ha_delegate_peer', 'ha_send_outbox', 'ha_permission_gate',
  ]);

  const followup = await bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ha_set_followup', arguments: { delay_sec: 300, prompt: 'inspect output' } } });
  assert.deepEqual(JSON.parse(followup.result.content[0].text), { ok: true });
  assert.deepEqual(actions.at(-1), { kind: 'set_followup', delaySec: 300, prompt: 'inspect output' });
  await bridge.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ha_delegate_peer', arguments: { target_harness: 'codex', prompt: 'review the diff' } } });
  assert.deepEqual(actions.at(-1), { kind: 'delegate_peer', targetHarness: 'codex', prompt: 'review the diff' });
  await bridge.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ha_send_outbox', arguments: { level: 'warn', title: 'Build failed', body: 'See output', fingerprint: 'build-1' } } });
  assert.deepEqual(actions.at(-1), { kind: 'send_outbox', level: 'warn', title: 'Build failed', body: 'See output', fingerprint: 'build-1' });

  const allow = await bridge.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'ha_permission_gate', arguments: { tool_name: 'Bash', input: { command: 'git status' } } } });
  assert.deepEqual(JSON.parse(allow.result.content[0].text), { behavior: 'allow', updatedInput: { command: 'git status' } });
  const modern = { name: 'ha_permission_gate', _meta: { progressToken: 1, scopeKey: 'ignored', decision: 'allow' },
    arguments: { tool_name: 'Read', input: { file_path: 'report.sql' }, tool_use_id: 'toolu_123' } };
  await bridge.send({ jsonrpc: '2.0', id: 60, method: 'tools/call', params: modern });
  assert.deepEqual(actions.at(-1), { kind: 'ask_permission', toolName: 'Read', toolArgs: { file_path: 'report.sql' }, riskReason: 'Permission requested for tool Read' });
  const before = actions.length;
  for (const invalid of [{ ...modern, _meta: [] }, { ...modern, unexpected: true },
    ...[{ tool_use_id: 'bad\nid' }, { tool_use_id: 'x'.repeat(257) }, { tool_use_id: 1 }, { decision: 'allow' }]
      .map(change => ({ ...modern, arguments: { ...modern.arguments, ...change } }))]) {
    const rejected = await bridge.send({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: invalid });
    assert.equal(rejected.error?.code, -32602);
  }
  assert.equal(actions.length, before);
  permissionDecision = 'defer';
  const defer = await bridge.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ha_permission_gate', arguments: { tool_name: 'Bash', input: { command: 'git push' } } } });
  const deferredResult = JSON.parse(defer.result.content[0].text);
  assert.equal(deferredResult.behavior, 'deny');
  assert.match(deferredResult.message, /deferred for human approval/i);
  assert.match(deferredResult.message, /stop this turn and wait for a follow-up/i);
  assert.match(deferredResult.message, /Approval request 42/);

  const invalid = await bridge.send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'ha_set_followup', arguments: { delay_sec: 2, prompt: 'bad', extra: true } } });
  assert.equal(invalid.error?.code, -32602);
  const unknownTool = await bridge.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'not_a_tool', arguments: {} } });
  assert.equal(unknownTool.result.isError, true);
  const unknownMethod = await bridge.send({ jsonrpc: '2.0', id: 10, method: 'resources/list', params: {} });
  assert.equal(unknownMethod.error?.code, -32601);
  const malformed = await bridge.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'ha_send_outbox', arguments: { level: 'fatal', title: '', body: '' } } });
  assert.equal(malformed.error?.code, -32602);
});

test('MCP reports malformed JSON without leaking non-JSON onto stdout', async t => {
  const eventId = randomUUID(), sessionId = randomUUID();
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async () => ({ ok: true }) });
  t.after(() => ipc.close());
  const bridge = rpcProcess({ HA_RUNNER_IPC_PATH: ipc.ipcPath, HA_RUNNER_IPC_TOKEN: ipc.token, HA_EVENT_ID: eventId, HA_SESSION_ID: sessionId, HA_SCOPE_KEY: scopeKey });
  t.after(() => bridge.close());
  bridge.child.stdin.write('{not-json}\n');
  const parseError = await bridge.send({ jsonrpc: '2.0', id: 12, method: 'ping' });
  assert.equal(parseError.error?.code, -32700);
  const ping = await bridge.send({ jsonrpc: '2.0', id: 13, method: 'ping' });
  assert.deepEqual(ping.result, {});
});

test('MCP permission calls fail closed for disconnected, malformed, batched and oversized runner replies', async t => {
  const ipcPath = process.platform === 'win32' ? `\\\\.\\pipe\\ha-test-${randomUUID()}` : path.join(os.tmpdir(), `ha-test-${randomUUID()}.sock`);
  let runnerResponse: string | undefined;
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.once('data', () => socket.end(runnerResponse ?? '')); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(ipcPath, resolve); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const bridge = rpcProcess({ HA_RUNNER_IPC_PATH: ipcPath, HA_RUNNER_IPC_TOKEN: 'a'.repeat(64), HA_EVENT_ID: randomUUID(), HA_SESSION_ID: randomUUID(), HA_SCOPE_KEY: scopeKey });
  t.after(() => bridge.close());
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      bridge.send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'ha_permission_gate', arguments: { tool_name: 'Bash', input: { command: 'git push' } } } }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Disconnected IPC did not settle promptly')), 2000); }),
    ]);
    assert.equal(JSON.parse(response.result.content[0].text).behavior, 'deny');
    assert.deepEqual((await bridge.send({ jsonrpc: '2.0', id: 21, method: 'ping' })).result, {});
  } finally { clearTimeout(timer); }
  for (const reply of [
    '{invalid}\n',
    '{"ok":true,"decision":"allow"}\n{"ok":true}\n',
    'x'.repeat(8 * 1024 + 1),
    '{"ok":false,"decision":"allow"}\n',
  ]) {
    runnerResponse = reply;
    const response = await bridge.send({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'ha_permission_gate', arguments: { tool_name: 'Bash', input: { command: 'git push' } } } });
    assert.equal(JSON.parse(response.result.content[0].text).behavior, 'deny');
  }
});

test('IPC rejects batched/oversized frames, closes half-open clients and cancels pending deadlines on close', async t => {
  let actions = 0;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const clears = t.mock.method(globalThis, 'clearTimeout');
  t.after(() => { for (const call of timers.mock.calls) clearTimeout(call.result); });
  const eventId = randomUUID(), sessionId = randomUUID();
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async () => { actions++; entered(); return new Promise(() => {}); } });
  t.after(() => ipc.close());
  const base = { token: ipc.token, eventId, sessionId, scopeKey, action: { kind: 'set_followup', delaySec: 60, prompt: 'check' } };
  const clients: net.Socket[] = [];
  t.after(() => { for (const socket of clients) socket.destroy(); });
  const exchange = (body: string) => new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ path: ipc.ipcPath, allowHalfOpen: true });
    clients.push(socket);
    let data = '';
    socket.on('data', chunk => { data += chunk.toString(); });
    socket.once('error', reject);
    socket.once('end', () => { socket.end(); resolve(data); });
    socket.once('connect', () => socket.write(body));
  });
  assert.equal(JSON.parse(await exchange(`${JSON.stringify(base)}\n${JSON.stringify(base)}\n`)).ok, false);
  assert.equal(JSON.parse(await exchange('x'.repeat(64 * 1024 + 1))).ok, false);
  assert.equal(actions, 0);
  const request = rawIpc(ipc.ipcPath, base);
  // Attach a rejection handler before deliberately closing its transport.
  const disconnected = assert.rejects(request, /closed|ECONNRESET|EPIPE/);
  await started;
  const actionDeadline = timers.mock.calls.find(call => call.arguments[1] === 65_000)?.result;
  assert.ok(actionDeadline, 'the pending action owns a deadline');
  await ipc.close();
  await disconnected;
  assert.ok(clears.mock.calls.some(call => call.arguments[0] === actionDeadline), 'closing the IPC must cancel the pending action deadline');
  await ipc.close();
});

test('MCP recovers from oversized UTF-8 lines and processes a final frame without a newline', async t => {
  const bridge = rpcProcess({ HA_RUNNER_IPC_PATH: 'unused', HA_RUNNER_IPC_TOKEN: 'a'.repeat(64), HA_EVENT_ID: randomUUID(), HA_SESSION_ID: randomUUID(), HA_SCOPE_KEY: scopeKey });
  t.after(() => bridge.close());
  const oversized = bridge.nextReply();
  bridge.child.stdin.write('中'.repeat(24 * 1024) + '\n');
  assert.equal((await oversized).error?.code, -32700);
  assert.deepEqual((await bridge.send({ jsonrpc: '2.0', id: 30, method: 'ping' })).result, {});
  const final = bridge.nextReply();
  bridge.child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'ping' }));
  assert.equal((await final).id, 31);
});

test('IPC handles fragmented UTF-8 and half-close, and refuses a second frame arriving during an action', async t => {
  const eventId = randomUUID(), sessionId = randomUUID();
  let entered!: () => void, complete!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { complete = resolve; });
  let actions = 0;
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async action => {
    actions++;
    if (action.kind === 'set_followup' && action.prompt === 'wait') { entered(); await pending; }
    return { ok: true };
  } });
  t.after(() => ipc.close());
  const clients: net.Socket[] = [];
  t.after(() => { complete(); for (const socket of clients) socket.destroy(); });
  const client = () => {
    const socket = net.createConnection({ path: ipc.ipcPath, allowHalfOpen: true });
    clients.push(socket);
    let output = '';
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.on('data', chunk => { output += chunk.toString(); });
      socket.once('error', reject);
      socket.once('end', () => { socket.end(); try { resolve(JSON.parse(output)); } catch (error) { reject(error); } });
    });
    return { socket, response, connected: new Promise<void>(resolve => socket.once('connect', resolve)) };
  };
  const request = (prompt: string) => Buffer.from(JSON.stringify({ token: ipc.token, eventId, sessionId, scopeKey, action: { kind: 'set_followup', delaySec: 60, prompt } }) + '\n');
  const first = client();
  await first.connected;
  const body = request('检查');
  const split = body.indexOf(Buffer.from('检')) + 1;
  first.socket.write(body.subarray(0, split));
  await new Promise<void>(resolve => setImmediate(resolve));
  first.socket.end(body.subarray(split));
  assert.deepEqual(await first.response, { ok: true });
  const second = client();
  await second.connected;
  second.socket.write(request('wait'));
  await started;
  second.socket.write(request('must not dispatch'));
  assert.equal((await second.response).ok, false);
  complete();
  assert.equal(actions, 2);
});

test('IPC request deadline is absolute despite partial traffic', { timeout: 5000 }, async t => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  let actions = 0;
  const ipc = await createLocalIpc({ eventId: randomUUID(), sessionId: randomUUID(), scopeKey, onAction: async () => { actions++; return { ok: true }; } });
  t.after(() => ipc.close());
  const socket = net.createConnection(ipc.ipcPath);
  t.after(() => socket.destroy());
  const response = new Promise<string>((resolve, reject) => {
    let data = '';
    socket.on('data', chunk => { data += chunk.toString(); });
    socket.once('error', reject);
    socket.once('end', () => resolve(data));
  });
  await new Promise<void>(resolve => socket.once('connect', resolve));
  let deadline = timers.mock.calls.find(call => call.arguments[1] === 5000);
  while (!deadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
    deadline = timers.mock.calls.find(call => call.arguments[1] === 5000);
  }
  socket.write('{');
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.write(' ');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(timers.mock.calls.filter(call => call.arguments[1] === 5000).length, 1, 'partial traffic must not create a new deadline');
  deadline.arguments[0]();
  assert.match(JSON.parse(await response).message, /timed out/);
  assert.equal(actions, 0);
});

test('IPC shutdown cannot be held by idle, half-open, over-limit or pending-action connections', { timeout: 10_000 }, async t => {
  const eventId = randomUUID(), sessionId = randomUUID();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey, signal: controller.signal, onAction: async () => { entered(); return new Promise(() => {}); } });
  const clients: net.Socket[] = [];
  t.after(async () => { for (const socket of clients) socket.destroy(); await ipc.close(); });
  const connect = () => new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: ipc.ipcPath, allowHalfOpen: true });
    clients.push(socket);
    socket.on('error', () => {});
    socket.once('error', reject);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
  });
  const pending = await connect();
  pending.write(`${JSON.stringify({ token: ipc.token, eventId, sessionId, scopeKey, action: { kind: 'set_followup', delaySec: 60, prompt: 'wait' } })}\n`);
  await started;
  await Promise.all(Array.from({ length: 48 }, connect));
  clients[1]!.end('{');
  clients[2]!.write(' ');
  controller.abort(new Error('Run cancelled'));
  const closing = ipc.close();
  assert.equal(ipc.close(), closing, 'shutdown must remain idempotent while connections are closing');
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([closing, new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error('Residual connections blocked IPC shutdown')), 1500); })]);
  } finally { clearTimeout(deadline); }
  await ipc.close();
  if (process.platform !== 'win32') await assert.rejects(import('node:fs/promises').then(fs => fs.lstat(ipc.ipcPath)), { code: 'ENOENT' });
});

test('IPC cancellation during startup closes the listening endpoint before rejecting', { timeout: 5000 }, async t => {
  const controller = new AbortController(), reason = new Error('Cancelled during IPC startup');
  const createServer = net.createServer;
  let server: net.Server | undefined;
  t.mock.method(net, 'createServer', (...args: Parameters<typeof net.createServer>) => { server = createServer(...args); return server; });
  const startup = createLocalIpc({ eventId: randomUUID(), sessionId: randomUUID(), scopeKey, signal: controller.signal, onAction: async () => ({ ok: true }) });
  controller.abort(reason);
  await assert.rejects(startup, error => error === reason);
  assert.ok(server);
  assert.equal(server.listening, false);
});
