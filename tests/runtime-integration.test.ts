import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHomeServer } from '../src/server/app.js';
import { Agent } from '../src/runner/agent.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import type { DriverRequest, DriverResponse } from '../src/runtime/types.js';
import { hash, secret, type Device } from '../src/server/store.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

const answer = (content = ''): DriverResponse => ({ content, toolCalls: [], usage: { inputTokens: 20, outputTokens: 10 } });
const exec = promisify(execFile);
async function setup(t: { after: (fn: () => Promise<void>) => void }, generate: (request: DriverRequest) => Promise<DriverResponse> = async () => answer(), enabled = true) {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`, db = path.join(f.directory, 'runtime.sqlite');
  const config = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: String(enabled), HOMEAGENT_WEBHOOK_SECRET: 'webhook-test-secret-'.repeat(3) }, db);
  const requests: DriverRequest[] = [];
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db, password: 'runtime-integration-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1, runtime: config }, {
    runtimeDriver: { generate: async request => { requests.push(structuredClone({ ...request, signal: undefined })); return generate(request); } },
  });
  const deviceId = randomUUID(), token = secret();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'Runtime Runner', tokenHash: hash(token), revoked: false, paused: false, projects: [], platform: '', lastSeen: 0, created: Date.now() });
  setDeviceProjects(relay.store, deviceId, f.config);
  await relay.listen(); f.config.server = base;
  const agent = new Agent(f.config, { server: base, deviceId, token }, () => {}), clients: Client[] = [];
  agent.start(); await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  t.after(async () => { for (const client of clients) await client.close(); await relay.close(); await agent.close(); await f.cleanup(); });
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'runtime-integration-password' }) });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!, state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as { csrf: string };
  const headers = { cookie, origin: base, 'x-csrf-token': state.csrf, 'content-type': 'application/json' };
  const request = (route: string, body?: unknown, method = 'POST') => fetch(base + route, body === undefined ? { headers: { cookie } } : { method, headers, body: JSON.stringify(body) });
  const key = `proj:${deviceId}:workspace`;
  const scope = await request('/api/runtime/scopes', { scopeKey: key, deviceId, projectId: 'workspace', enabled: true, allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: false });
  assert.equal(scope.status, 201, await scope.text());
  const mcp = async (scopes: Array<'read' | 'write'>) => {
    const raw = relay.store.mintToken({ id: `client:${randomUUID()}`, kind: 'pat', clientId: 'runtime-test', family: randomUUID(), scopes, devices: [deviceId], projects: ['workspace'], projectGrants: { [deviceId]: ['workspace'] }, expires: Date.now() + 60000 });
    const client = new Client({ name: 'runtime-integration', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${raw}` } } })); return client;
  };
  return { f, base, relay, requests, request, headers, key, deviceId, config, mcp, agent };
}

test('runtime MCP exposes only authorized delegation operations, not legacy submit or Runner tools', async t => {
  const f = await setup(t);
  assert.equal((await fetch(f.base + '/api/runtime/state')).status, 401);
  assert.equal((await fetch(f.base + '/api/runtime/events', { method: 'POST', headers: { cookie: f.headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ scopeKey: f.key, text: 'unauthorized' }) })).status, 403);
  assert.equal((await f.request('/api/kanban/tasks')).status, 404);
  assert.equal((await f.request('/api/kanban/tasks', { title: 'old' })).status, 404);
  assert.equal((await fetch(f.base + '/sw.js')).status, 200);
  assert.equal((await fetch(f.base + '/manifest.webmanifest')).status, 200);
  assert.equal((await f.request('/api/runtime/push/config')).status, 200);
  const client = await f.mcp(['read', 'write']), tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['delegate_run', 'handoff_work', 'inspect_runs', 'inspect_work', 'list_runners', 'resolve_approval', 'resolve_work_decision', 'resume_work', 'revise_work', 'steer_or_reply']);
  const readOnly = await f.mcp(['read']);
  assert.deepEqual((await readOnly.listTools()).tools.map(tool => tool.name).sort(), ['inspect_runs', 'inspect_work', 'list_runners']);
  assert.equal((await readOnly.callTool({ name: 'delegate_run', arguments: { scope_key: f.key, prompt: 'denied' } })).isError, true);
  assert.equal((await client.callTool({ name: 'submit_event', arguments: { scopeKey: f.key, text: 'legacy endpoint is not public' } })).isError, true);
});

test('authenticated exact event lookup recovers a queued session beyond both timeline limits and checks its scope', async t => {
  const f = await setup(t, async () => answer(), false), store = f.relay.runtime.store;
  const session = store.createSession(f.key);
  const original = store.enqueueEvent({ scopeKey: f.key, source: 'user', dedupeKey: 'old-queued-receipt',
    sessionId: session.id, payload: { text: 'Recover this queued conversation' } }).event;
  for (let index = 0; index < 205; index++) store.enqueueEvent({ scopeKey: f.key, source: 'user',
    dedupeKey: `newer-receipt-${index}`, payload: { text: 'A newer conversation' } });
  const events = await (await f.request(`/api/runtime/events?${new URLSearchParams({ scopeKey: f.key })}`)).json() as { events: Array<{ id: string }> };
  assert.equal(events.events.length, 200);
  assert.equal(events.events.some(event => event.id === original.id), false);
  assert.equal(f.relay.runtime.state().events.some(event => event.id === original.id), false);
  const route = `/api/runtime/events/${original.id}?${new URLSearchParams({ scopeKey: f.key })}`;
  assert.equal((await fetch(f.base + route)).status, 401);
  const response = await f.request(route);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { event: unknown }).event, store.getEvent(original.id));
  assert.equal((await f.request(`/api/runtime/events/${original.id}?${new URLSearchParams({ scopeKey: `${f.key}-other` })}`)).status, 404);
  assert.equal((await f.request(`/api/runtime/events/${randomUUID()}?${new URLSearchParams({ scopeKey: f.key })}`)).status, 404);
  assert.equal((await f.request(`/api/runtime/events/${original.id}`)).status, 400);
  assert.equal((await f.request(`/api/runtime/events/not-an-id?${new URLSearchParams({ scopeKey: f.key })}`)).status, 400);
  assert.equal(f.requests.length, 0);
});

test('device directory/permission changes require explicit scope reconfirmation before spending model tokens', async t => {
  const f = await setup(t), device = f.relay.store.get<Device>('devices', f.deviceId)!;
  const response = await f.request(`/api/devices/${f.deviceId}/permissions`, { expectedRevision: 0, durationMinutes: null,
    projects: device.permissions!.projects.map(project => ({ ...project, root: f.f.outside })) });
  assert.equal(response.status, 200);
  const rejected = await f.request('/api/runtime/events', { scopeKey: f.key, text: 'must reconfirm new directory' });
  assert.equal(rejected.status, 409); assert.equal(f.requests.length, 0);
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);
});

test('nightly dreaming archives completed sessions first and exposes only memory tools', async t => {
  const f = await setup(t);
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'evidence from the previous session' });
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.status === 'done'));
  f.relay.runtime.store.putTimer({ id: randomUUID(), scopeKey: f.key, kind: 'dreaming', cronExpr: null, intervalSec: 86400, sessionId: null,
    precheck: null, lastHash: null, nextRunAt: Date.now() - 1, prompt: 'reconcile memory', enabled: true, followupDepth: 0 });
  await f.relay.runtime.timers.tick();
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2);
  assert.deepEqual(f.requests[1]!.tools.map(tool => tool.name).sort(), ['memory_read', 'memory_write']);
  const files = await f.relay.runtime.memory.list(f.key), archive = files.find(file => file.path.startsWith('archives/') && file.path.endsWith('.json'));
  assert.ok(archive); assert.ok(files.some(file => file.path.startsWith('daily/')));
  assert.ok((await f.relay.runtime.memory.read(f.key, archive.path)).includes('evidence from the previous session'));
});

test('only an explicitly configured fixed test alias in a verified linked worktree runs unattended', async t => {
  let turns = 0;
  const f = await setup(t, async () => ++turns === 1 ? { ...answer(), toolCalls: [{ id: 'fixed-test', name: 'run_command', args: { executable: 'safe-test', args: [], waitMs: 20000 } }] } : answer());
  await exec('git', ['init', '-b', 'main'], { cwd: f.f.root, windowsHide: true });
  await writeFile(path.join(f.f.root, 'seed.txt'), 'seed');
  await exec('git', ['add', 'seed.txt'], { cwd: f.f.root, windowsHide: true });
  await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed'], { cwd: f.f.root, windowsHide: true });
  const worktree = path.join(f.f.outside, 'test-worktree');
  await exec('git', ['worktree', 'add', '-b', 'runtime-tests', worktree], { cwd: f.f.root, windowsHide: true });
  const desired = structuredClone(f.f.config);
  desired.projects[0]!.root = worktree; desired.projects[0]!.gitCommonDir = path.join(f.f.root, '.git');
  desired.projects[0]!.commandAliases['safe-test'] = { executable: process.execPath, args: ['-e', 'require("fs").writeFileSync("test-result.txt","fixed")'] };
  setDeviceProjects(f.relay.store, f.deviceId, desired);
  const device = f.relay.store.get<Device>('devices', f.deviceId)!; device.permissions!.revision = 1; device.permissionAppliedRevision = undefined;
  f.relay.store.put('devices', f.deviceId, device); f.relay.hub.sendPermissions(f.deviceId);
  await waitFor(() => f.relay.store.get<Device>('devices', f.deviceId)?.permissionAppliedRevision === 1);
  f.config.safeTestAliases = ['safe-test'];
  const saved = await f.request('/api/runtime/scopes', { scopeKey: f.key, deviceId: f.deviceId, projectId: 'workspace', enabled: true,
    allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true });
  assert.equal(saved.status, 200, await saved.text());
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'run the fixed test' });
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.status === 'done'));
  const session = f.relay.runtime.store.listSessions(f.key)[0]!;
  assert.ok(!session.messages.some(message => message.role === 'tool' && message.content.includes('"isError":true')), JSON.stringify(session.messages));
  assert.equal(f.relay.runtime.store.listDeferred(f.key).length, 0);
  assert.equal(await readFile(path.join(worktree, 'test-result.txt'), 'utf8'), 'fixed');
});

test('durable events wake once, dedupe conflicts reject, and replies retain the exact session', async t => {
  const f = await setup(t);
  assert.equal(f.requests.length, 0, 'idle scopes do not call a model');
  const body = { scopeKey: f.key, text: 'inspect', dedupeKey: 'single-event' };
  assert.equal((await f.request('/api/runtime/events', body)).status, 202);
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.status === 'done'));
  assert.equal((await f.request('/api/runtime/events', body)).status, 200);
  assert.equal((await f.request('/api/runtime/events', { ...body, text: 'different' })).status, 409);
  assert.equal(f.requests.length, 1);
  const original = f.relay.runtime.store.listEvents(f.key)[0]!;
  assert.ok(original.sessionId);
  assert.equal((await f.request('/api/runtime/events', { scopeKey: f.key, text: 'reply', sessionId: original.sessionId })).status, 202);
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2);
  assert.equal(f.relay.runtime.store.listSessions(f.key).length, 1);
  assert.ok(f.requests[1]!.messages.some(message => message.content.includes('inspect')));
});

test('model reads actual local files through WSS and only explicit outbox delivers results', async t => {
  let turns = 0;
  const f = await setup(t, async () => {
    if (++turns === 1) return { ...answer(), toolCalls: [{ id: 'read-local', name: 'read_file', args: { path: 'evidence.txt' } }] };
    if (turns === 2) return { ...answer(), toolCalls: [{ id: 'deliver', name: 'send_outbox', args: { text: 'Verified the local evidence.', dedupe_key: 'evidence' } }] };
    return answer('This final text stays in the session.');
  });
  await writeFile(path.join(f.f.root, 'evidence.txt'), 'actual-runner-content');
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'read evidence and report' });
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.status === 'done'));
  await f.relay.runtime.outbox.tick();
  assert.ok(f.requests[1]!.messages.some(message => message.role === 'tool' && message.content.includes('actual-runner-content')));
  const outbox = f.relay.runtime.store.listOutbox(f.key);
  assert.equal(outbox.length, 1); assert.equal(outbox[0]!.status, 'sent');
  assert.equal(outbox[0]!.payload.text, 'Verified the local evidence.');
});

test('risky WSS command sleeps until approval then resumes exactly once without replay', async t => {
  let turns = 0;
  const f = await setup(t, async () => ++turns === 1 ? { ...answer(), toolCalls: [{ id: 'approved-command', name: 'run_command', args: {
    executable: process.execPath, args: ['-e', 'require("fs").appendFileSync("approved.txt","once")'], waitMs: 20000,
  } }] } : answer('complete'));
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'perform the command' });
  const approval = await waitFor(() => f.relay.runtime.store.listDeferred(f.key).find(call => call.state === 'pending'));
  await assert.rejects(readFile(path.join(f.f.root, 'approved.txt')));
  await delay(60); assert.equal(f.requests.length, 1, 'waiting approval does not poll model');
  assert.equal(f.relay.runtime.worker.activeScopeKeys().length, 0);
  const refreshedPreview = await (f.relay.runtime as any).preview(f.relay.runtime.store.getScope(f.key), { id: approval.toolUseId, name: approval.toolName, args: approval.toolArgs }, new AbortController().signal);
  assert.deepEqual(refreshedPreview, approval.preview.live, 'unchanged workspace has a stable approval snapshot');
  assert.equal((await f.request(`/api/runtime/approvals/${approval.id}/resolve`, { decision: 'approved' })).status, 200);
  await waitFor(() => f.relay.runtime.store.getDeferred(approval.id)?.state === 'executed');
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2);
  const settled = f.relay.runtime.store.getSession(approval.sessionId)!.messages.find(message => message.role === 'tool' && message.toolCallId === 'approved-command');
  assert.ok(settled && !settled.content.includes('"isError":true'), settled?.content);
  assert.equal(await readFile(path.join(f.f.root, 'approved.txt'), 'utf8'), 'once');
  assert.equal((await f.request(`/api/runtime/approvals/${approval.id}/resolve`, { decision: 'approved' })).status, 409);
  assert.equal(f.relay.runtime.store.listSessions(f.key).length, 1);
  assert.ok(f.requests[1]!.messages.some(message => message.role === 'tool' && message.toolCallId === 'approved-command'));
});

test('changed live file state invalidates a frozen approval before any write', async t => {
  const f = await setup(t, async () => ({ ...answer(), toolCalls: [{ id: 'write-reviewed', name: 'write_file', args: { path: 'reviewed.txt', content: 'approved proposal' } }] }));
  await writeFile(path.join(f.f.root, 'reviewed.txt'), 'before');
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'propose write' });
  const approval = await waitFor(() => f.relay.runtime.store.listDeferred(f.key).find(call => call.state === 'pending'));
  await writeFile(path.join(f.f.root, 'reviewed.txt'), 'independent change');
  await f.request(`/api/runtime/approvals/${approval.id}/resolve`, { decision: 'approved' });
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).filter(event => event.status === 'done').length === 2);
  assert.equal(await readFile(path.join(f.f.root, 'reviewed.txt'), 'utf8'), 'independent change');
  assert.equal(f.requests.length, 1, 'invalidated approval settles without another model request');
});

test('signed webhook is replay bounded, idempotent, and never resumes a prior session', async t => {
  const f = await setup(t), timestamp = String(Math.floor(Date.now() / 1000)), raw = JSON.stringify({ text: 'webhook update', data: { marker: 'signed' } });
  const signed = (time: string) => `sha256=${createHmac('sha256', f.config.webhookSecret!).update(`v1\n${time}\n${f.key}\nwebhook-once\n${raw}`).digest('hex')}`;
  const send = (time: string, signature: string) => fetch(`${f.base}/hooks/runtime/${encodeURIComponent(f.key)}`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-homeagent-timestamp': time, 'x-homeagent-delivery': 'webhook-once', 'x-homeagent-signature': signature }, body: raw });
  assert.equal((await send(timestamp, 'sha256=' + '0'.repeat(64))).status, 401);
  const old = String(Number(timestamp) - 600); assert.equal((await send(old, signed(old))).status, 401);
  assert.equal((await send(timestamp, signed(timestamp))).status, 202);
  assert.equal((await send(timestamp, signed(timestamp))).status, 200);
  const retargeted = await fetch(`${f.base}/hooks/runtime/${encodeURIComponent('proj:another')}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-homeagent-timestamp': timestamp, 'x-homeagent-delivery': 'webhook-once', 'x-homeagent-signature': signed(timestamp),
  }, body: raw });
  assert.equal(retargeted.status, 401, 'signature binds the destination scope');
  const renamedDelivery = await fetch(`${f.base}/hooks/runtime/${encodeURIComponent(f.key)}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-homeagent-timestamp': timestamp, 'x-homeagent-delivery': 'different-id', 'x-homeagent-signature': signed(timestamp),
  }, body: raw });
  assert.equal(renamedDelivery.status, 401, 'signature binds the idempotency key');
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.status === 'done'));
  assert.equal(f.requests.length, 1); assert.equal(f.relay.runtime.store.listEvents(f.key)[0]!.source, 'webhook');
});

test('pausing a device retains unclaimed events through repeated housekeeping wakes', async t => {
  let first = true;
  const f = await setup(t, async request => {
    if (!first) return answer(); first = false;
    return new Promise((_, reject) => request.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'in progress' });
  await waitFor(() => f.requests.length === 1);
  await f.request('/api/runtime/events', { scopeKey: f.key, text: 'leave queued' });
  const device = f.relay.store.get<Device>('devices', f.deviceId)!; device.paused = true; f.relay.store.put('devices', device.id, device);
  await f.relay.runtime.worker.cancelScope(f.key);
  for (let i = 0; i < 3; i++) f.relay.runtime.requestWake(f.key);
  await delay(1100);
  assert.equal(f.relay.runtime.store.listEvents(f.key).find(event => event.payload.text === 'leave queued')!.status, 'pending');
  assert.equal(f.requests.length, 1);
  device.paused = false; f.relay.store.put('devices', device.id, device); f.relay.runtime.requestWake(f.key);
  await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.payload.text === 'leave queued')?.status === 'done');
});

test('Runner failures receive acknowledgement only after durable inbox admission and are deduplicated', async t => {
  const f = await setup(t), client = await f.mcp(['read', 'write']);
  const token = f.relay.store.mintToken({ id: 'failure-owner', kind: 'pat', clientId: 'failure-test', family: randomUUID(), scopes: ['read', 'execute'],
    devices: [f.deviceId], projects: ['workspace'], expires: Date.now() + 60000 });
  const owner = f.relay.store.token(token)!;
  await f.relay.hub.invoke(owner, 'run_command', { deviceId: f.deviceId, projectId: 'workspace', executable: process.execPath,
    args: ['-e', 'process.exitCode=6'], waitMs: 20000 }, undefined, { family: owner.family, tokenHash: owner.tokenHash });
  const failed = await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.source === 'runner'));
  await waitFor(() => f.agent.tools.processes.pendingFailureEvents().length === 0);
  assert.equal(f.relay.runtime.store.listEvents(f.key).filter(event => event.source === 'runner').length, 1);
  assert.equal(f.relay.runtime.runnerFailure(f.deviceId, 'workspace', failed.payload.jobId as string, randomUUID()), 'accepted');
  assert.equal(f.relay.runtime.store.listEvents(f.key).filter(event => event.source === 'runner').length, 1);
  assert.ok(client);
});

test('unacknowledged Runner failures remain verifiable after history pruning and a Runner restart', { timeout: 30000 }, async t => {
  const f = await setup(t); f.agent.config.maxJobHistory = 10;
  const unavailable = t.mock.method(f.relay.hub, 'onRuntimeFailure', () => { throw new Error('Inbox temporarily unavailable'); });
  const raw = f.relay.store.mintToken({ id: 'restart-failure-owner', kind: 'pat', clientId: 'failure-restart-test', family: randomUUID(), scopes: ['read', 'execute'],
    devices: [f.deviceId], projects: ['workspace'], expires: Date.now() + 60000 });
  const owner = f.relay.store.token(raw)!;
  const execute = async (code: number) => {
    const output = await f.relay.hub.invoke(owner, 'run_command', { deviceId: f.deviceId, projectId: 'workspace', executable: process.execPath,
      args: ['-e', `process.exitCode=${code}`], waitMs: 20000 }, undefined, { family: owner.family, tokenHash: owner.tokenHash });
    assert.ok(!output.isError, output.content[0]!.text);
  };
  await execute(9);
  await waitFor(() => unavailable.mock.callCount() > 0);
  const pending = f.agent.tools.processes.pendingFailureEvents()[0]!;
  assert.ok(pending, 'Failed durable admission leaves the Runner receipt pending');
  assert.equal(f.relay.runtime.store.listEvents(f.key).filter(event => event.source === 'runner').length, 0);
  for (let i = 0; i < 3; i++) await execute(0);
  assert.ok(f.agent.tools.processes.snapshot().some(job => job.id === pending.job.id));
  const previousInstance = f.relay.store.get<Device>('devices', f.deviceId)!.runnerInstanceId;
  await f.agent.close();
  unavailable.mock.restore();
  const restarted = new Agent(f.agent.config, f.agent.credential, () => {});
  try {
    assert.deepEqual(restarted.tools.processes.pendingFailureEvents(), [pending]);
    restarted.start();
    const received = await waitFor(() => f.relay.runtime.store.listEvents(f.key).find(event => event.source === 'runner'));
    await waitFor(() => restarted.tools.processes.pendingFailureEvents().length === 0);
    const currentInstance = f.relay.store.get<Device>('devices', f.deviceId)!.runnerInstanceId;
    assert.notEqual(currentInstance, previousInstance);
    assert.equal(f.relay.hub.jobMirror.get(f.deviceId, pending.job.id)?.runnerInstanceId, currentInstance);
    assert.equal(received.payload.jobId, pending.job.id);
    assert.equal(f.relay.runtime.store.listEvents(f.key).filter(event => event.source === 'runner').length, 1);
  } finally { await restarted.close(); }
});

test('live Runner probes expose only a hash and suppress unchanged periodic model wakes', async t => {
  const f = await setup(t), scope = f.relay.runtime.store.getScope(f.key)!;
  const probe = { executable: process.execPath, args: ['-e', 'console.log("stable-secret-marker")'], cwd: '.', timeoutMs: 5000 };
  const fingerprint = await f.relay.runtime.probe(scope, probe);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(!fingerprint.includes('stable-secret-marker'));
  const timer = f.relay.runtime.store.putTimer({ id: randomUUID(), scopeKey: f.key, kind: 'schedule', cronExpr: null, intervalSec: 60, sessionId: null,
    precheck: probe, lastHash: fingerprint, nextRunAt: Date.now() - 1000, prompt: 'unchanged state', enabled: true, followupDepth: 0 });
  await f.relay.runtime.timers.tick();
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);
  assert.equal(f.requests.length, 0);
  assert.ok(f.relay.runtime.store.getTimer(timer.id)!.nextRunAt > Date.now());
});

test('disabled runtime persists events without calling a model', async t => {
  const f = await setup(t, async () => { throw new Error('must not run'); }, false);
  assert.equal((await f.request('/api/runtime/events', { scopeKey: f.key, text: 'persist until enabled' })).status, 202);
  await delay(80); assert.equal(f.requests.length, 0);
  assert.equal(f.relay.runtime.store.listEvents(f.key)[0]!.status, 'pending');
  const response = await f.request('/api/runtime/state'), state = await response.json() as Record<string, unknown>;
  assert.equal(state.enabled, false); assert.ok(!JSON.stringify(state).includes(f.config.webhookSecret!));
});

test('full access requires an unrestricted worktree policy and either a write or execution grant', async t => {
  const f = await setup(t, async () => answer(), false);
  const event = { scopeKey: f.key, text: 'Inspect the bound project', access: 'full', isolatedWorktree: true };
  const saveScope = async (allowWrites: boolean, allowExecution: boolean, worktreeOnly: boolean, access: string[]) => {
    const saved = await f.request('/api/runtime/scopes', { scopeKey: f.key, deviceId: f.deviceId, projectId: 'workspace', allowWrites, allowExecution, worktreeOnly });
    assert.equal(saved.status, 200, await saved.text());
    const state = await f.request('/api/runtime/state');
    assert.equal(state.status, 200);
    assert.deepEqual((await state.json() as ReturnType<typeof f.relay.runtime.state>).scopeAccess, [{ scopeKey: f.key, access }]);
  };

  await saveScope(true, false, true, ['readonly', 'worktree']);
  const worktreeOnly = await f.request('/api/runtime/events', event);
  assert.equal(worktreeOnly.status, 403);
  assert.equal((await worktreeOnly.json() as { error: string }).error, 'worktree_required');

  await saveScope(false, false, false, ['readonly']);
  const noGrants = await f.request('/api/runtime/events', event);
  assert.equal(noGrants.status, 403);
  assert.deepEqual(await noGrants.json(), { error: 'scope_forbidden', message: '当前范围未授权写入或执行，无法使用完全访问。' });
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);

  await saveScope(false, true, false, ['readonly', 'worktree', 'full']);
  const accepted = await f.request('/api/runtime/events', event);
  assert.equal(accepted.status, 202);
  assert.deepEqual((await accepted.json() as { payload: unknown }).payload, { text: event.text, access: 'full', isolatedWorktree: false });
});

test('composer fields are strictly validated and persisted in the event payload', async t => {
  const f = await setup(t, async () => answer(), false);
  const event = { scopeKey: f.key, text: 'Inspect with the selected settings', harness: 'codex',
    model: 'provider/model:v1@dev-2.0', thinking: 'xhigh', access: 'readonly', isolatedWorktree: true };
  for (const override of [{ model: '' }, { model: 'model name' }, { model: 'model\n' }, { model: 'x'.repeat(129) },
    { thinking: 'maximum' }, { access: 'all' }, { unsupported: true }]) {
    const rejected = await f.request('/api/runtime/events', { ...event, ...override });
    assert.equal(rejected.status, 400, JSON.stringify(override));
    assert.equal((await rejected.json() as { error: string }).error, 'invalid_input');
  }
  assert.equal((await f.request('/api/runtime/events', event)).status, 202);
  const listed = await f.request(`/api/runtime/events?${new URLSearchParams({ scopeKey: f.key })}`);
  assert.equal(listed.status, 200);
  const { events } = await listed.json() as { events: ReturnType<typeof f.relay.runtime.store.listEvents> };
  assert.equal(events.length, 1);
  const { scopeKey: _, ...payload } = event;
  assert.deepEqual(events[0]?.payload, payload);
});

test('runtime state merges only scoped Runner model catalogs and sorts by harness then id', async t => {
  const f = await setup(t, async () => answer(), false);
  await f.agent.close(); // Supply only fixture reports, independent of locally installed CLIs.
  const { runnerHelloV2Schema } = await import('../src/shared/protocol-v2.js');
  const hello = (runnerId: string) => ({ type: 'runner.hello', runnerId, platform: process.platform, harnesses: [], workspaces: {} });
  const reportedModels = async () => {
    const state = await f.request('/api/runtime/state');
    assert.equal(state.status, 200);
    return (await state.json() as ReturnType<typeof f.relay.runtime.state>).models;
  };
  f.relay.store.put('runnerHarnesses', f.deviceId, runnerHelloV2Schema.parse(hello(f.deviceId)));
  assert.deepEqual(await reportedModels(), []);

  const otherDeviceId = randomUUID(), unscopedDeviceId = randomUUID();
  const device = f.relay.store.get<Device>('devices', f.deviceId)!;
  f.relay.store.put('devices', otherDeviceId, { ...device, id: otherDeviceId, tokenHash: hash(secret()) });
  const saved = await f.request('/api/runtime/scopes', { scopeKey: `proj:${otherDeviceId}:workspace`, deviceId: otherDeviceId, projectId: 'workspace' });
  assert.equal(saved.status, 201, await saved.text());

  const pi = { harness: 'pi', id: 'provider/sample', label: 'Sample', thinking: ['low', 'high'] };
  const claudeDefault = { harness: 'claude', id: 'default' }, claudeSonnet = { harness: 'claude', id: 'sonnet' };
  const codex = { harness: 'codex', id: 'default' };
  for (const [deviceId, models] of [[f.deviceId, [pi, claudeSonnet]], [otherDeviceId, [pi, codex, claudeDefault]],
    [unscopedDeviceId, [{ harness: 'pi', id: 'unscoped' }]]] as const) {
    f.relay.store.put('runnerHarnesses', deviceId, runnerHelloV2Schema.parse({ ...hello(deviceId), models }));
  }
  assert.deepEqual(await reportedModels(), [claudeDefault, claudeSonnet, codex, pi]);
  f.relay.store.put('runnerHarnesses', f.deviceId, runnerHelloV2Schema.parse({ ...hello(f.deviceId),
    harnesses: [{ kind: 'pi', executablePath: process.execPath, version: 'fixture' }], models: [pi, claudeSonnet] }));
  f.relay.store.put('runnerHarnesses', otherDeviceId, runnerHelloV2Schema.parse({ ...hello(otherDeviceId),
    harnesses: [{ kind: 'claude', executablePath: process.execPath, version: 'fixture' }], models: [claudeDefault] }));
  const scoped = f.relay.runtime.state().scopeEngines;
  assert.deepEqual(scoped.find(info => info.scopeKey === f.key)?.models, [pi]);
  assert.deepEqual(scoped.find(info => info.scopeKey === f.key)?.harnesses, ['pi']);
  assert.deepEqual(scoped.find(info => info.scopeKey === `proj:${otherDeviceId}:workspace`)?.models, [claudeDefault]);
  assert.ok(scoped.every(info => info.nativeFull.length === 0 && info.nativeFullReason));
  assert.ok(!JSON.stringify(scoped).includes(process.execPath));
});

test('native source cannot enter through signed webhook data, request-body spoofing, MCP or unauthenticated browser requests', async t => {
  const f = await setup(t, async () => answer(), false);
  const native = { scopeKey: f.key, text: 'Explicit native request', access: 'native_full', harness: 'codex' };
  assert.equal((await fetch(f.base + '/api/runtime/events', { method: 'POST', headers: { origin: f.base, 'content-type': 'application/json' }, body: JSON.stringify(native) })).status, 401);
  assert.equal((await fetch(f.base + '/api/runtime/events', { method: 'POST', headers: { cookie: f.headers.cookie, origin: f.base, 'content-type': 'application/json' }, body: JSON.stringify(native) })).status, 403);
  assert.equal((await f.request('/api/runtime/events', { ...native, source: 'user_native' })).status, 400);
  const raw = JSON.stringify({ text: native.text, data: { access: 'native_full', harness: 'codex', source: 'user_native', nativeBindingRevision: f.relay.runtime.store.getScope(f.key)!.updatedAt } });
  const timestamp = String(Math.floor(Date.now() / 1000)), delivery = 'native-webhook-denied';
  const signature = createHmac('sha256', f.config.webhookSecret!).update(`v1\n${timestamp}\n${f.key}\n${delivery}\n${raw}`).digest('hex');
  const response = await fetch(`${f.base}/hooks/runtime/${encodeURIComponent(f.key)}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-homeagent-timestamp': timestamp, 'x-homeagent-delivery': delivery, 'x-homeagent-signature': `sha256=${signature}`,
  }, body: raw });
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { error: string }).error, 'native_full_operator_only');
  const client = await f.mcp(['read', 'write']);
  const rejected = await client.callTool({ name: 'delegate_run', arguments: { scope_key: f.key, prompt: 'Do not elevate', access: 'native_full' } });
  assert.equal(rejected.isError, true);
  assert.equal(f.relay.runtime.store.listEvents(f.key).length, 0);
});
