import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, type ClientToken, type Device } from '../src/server/store.js';
import type { Work, WorkRun, WorkResult } from '../src/shared/workspace.js';
import { RUNNER_PROTOCOL } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, type RunExecute } from '../src/shared/protocol-v2.js';
import type { WorkspaceGitReceipt } from '../src/shared/workspace-git.js';
import { LOCAL_WORKSPACE_FAILOVER_CAPABILITY } from '../src/shared/protocol-v2.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

type PublicWork = Omit<Work, 'sessionId'>;
type WorkResponse = { work: PublicWork; inserted?: boolean };

async function harness(t: TestContext) {
  const f = await fixture();
  let port = await freePort(), base = `http://127.0.0.1:${port}`;
  const db = path.join(f.directory, 'workspace-acceptance.sqlite');
  const config = {
    host: '127.0.0.1', port, publicUrl: base, db, password: 'workspace-acceptance-password',
    sessionSecret: 'w'.repeat(64), trustProxyHops: 0, retentionDays: 1,
    runtime: loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true' }, db),
  };
  let server = createHomeServer(config);
  const clients = new Set<Client>(), devices = [randomUUID(), randomUUID()];
  const scopeKeys = devices.map(id => `${id}:workspace`);
  let headers: Record<string, string> = {};
  for (const [index, deviceId] of devices.entries()) {
    server.store.put('devices', deviceId, {
      id: deviceId, name: `Acceptance offline device ${index}`, tokenHash: hash(randomUUID()), revoked: false,
      paused: false, projects: [], platform: process.platform, lastSeen: 0, created: Date.now(),
    });
    setDeviceProjects(server.store, deviceId, f.config);
    const now = Date.now();
    server.runtime.store.upsertScope({
      scopeKey: scopeKeys[index]!, deviceId, projectId: 'workspace', enabled: true,
      allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true,
      createdAt: now, updatedAt: now, rootHash: hash(f.root), permissionRevision: 0,
    });
  }
  const closeClients = async () => {
    await Promise.all([...clients].map(client => client.close())); clients.clear();
  };
  t.after(async () => { await closeClients(); await server.close(); await f.cleanup(); });
  const login = async () => {
    const response = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ password: config.password }),
    });
    assert.equal(response.status, 302);
    const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
    const state = await (await fetch(base + '/api/state', { headers: { cookie, connection: 'close' } })).json() as { csrf: string };
    headers = { cookie, origin: base, 'x-csrf-token': state.csrf, 'content-type': 'application/json', connection: 'close' };
  };
  await server.listen(); await login();
  const request = (route: string, body?: unknown) => fetch(base + route, {
    headers, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const connect = async (raw?: string, project = 0, readonly = false) => {
    const client = new Client({ name: 'workspace-independent-acceptance', version: '1' });
    const credential = raw ?? server.store.mintToken({
      id: `acceptance:${randomUUID()}`, kind: 'pat', clientId: 'acceptance', family: randomUUID(),
      scopes: readonly ? ['read'] : ['read', 'write'], devices: [devices[project]!], projects: ['workspace'],
      projectGrants: { [devices[project]!]: ['workspace'] }, expires: Date.now() + 300_000,
    });
    clients.add(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${credential}` } },
    }));
    return client;
  };
  const plan = (title: string, project = 0) => ({
    scopeKey: scopeKeys[project]!, requestKey: randomUUID(), title,
    goal: 'Produce a preview while preserving the original files.',
    plan: 'Inspect the saved sample, produce a preview, then verify the original files are unchanged.',
    constraints: ['Do not change original files.'],
    acceptanceConditions: [{ id: 'preview', text: 'The preview is available and original files are unchanged.', command: { executable: 'verify-preview', args: [] } }],
    tasks: [{ id: 'implement', title: 'Build and verify the preview', instructions: 'Follow the saved plan.', conditionIds: ['preview'] }],
    preferences: { allowedHarnesses: ['codex'], preferredHarness: 'codex', maxRuns: 4 },
  });
  const create = async (title: string, project = 0) => {
    const response = await request('/api/workspaces', plan(title, project));
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json() as WorkResponse).work;
  };
  return {
    get base() { return base; }, request, connect, plan, create, scopeKeys, devices, root: f.root, protocolWorktree: f.outside,
    get headers() { return headers; }, get server() { return server; },
    restart: async () => {
      await closeClients(); await server.close();
      // A fresh listener avoids reusing the prior server's pooled HTTP connections.
      port = await freePort(); base = `http://127.0.0.1:${port}`;
      config.port = port; config.publicUrl = base;
      server = createHomeServer(config); await server.listen(); await login();
    },
  };
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.equal(content[0]?.type, 'text');
  return JSON.parse(content[0]!.text!) as T;
}

async function denied(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, true, `Unexpectedly allowed ${name}`);
}

async function workReceipt(response: Response, { status = 200, inserted = true } = {}) {
  // Drain the full snapshot before the connection closes. An unread large body
  // can leave Undici's HTTP parser paused when it receives EOF on Windows.
  const body = await response.text();
  assert.equal(response.status, status, body);
  const receipt = JSON.parse(body) as WorkResponse;
  assert.equal(receipt.inserted, inserted);
  return receipt.work;
}

test('workspace acceptance: cloud handoff and revision survive replay, a second assistant and server restart', async t => {
  const h = await harness(t), cloudA = await h.connect(), input = h.plan('Offline handoff');
  const first = await call<WorkResponse>(cloudA, 'handoff_work', input);
  const retry = await call<WorkResponse>(cloudA, 'handoff_work', input);
  assert.equal(retry.work.id, first.work.id);
  assert.equal(retry.inserted, false);
  assert.equal(first.work.revision, 1);
  assert.notEqual(first.work.status, 'completed', 'An accepted offline work is not a delivered result');
  assert.equal(first.work.deliveredAt, undefined);
  await denied(cloudA, 'handoff_work', { ...input, goal: 'A different goal with the same delivery identity' });

  const cloudB = await h.connect();
  const read = await call<WorkResponse>(cloudB, 'inspect_work', { workId: first.work.id });
  assert.equal(read.work.plan, input.plan);
  assert.deepEqual(read.work.constraints, input.constraints);
  assert.equal(Object.hasOwn(read.work, 'sessionId'), false, 'Cloud handoff must not disclose an execution session handle');
  const revision = { workId: first.work.id, expectedRevision: 1, requestKey: randomUUID(), request: 'Also group visually similar photos; retain original files.' };
  const revised = await call<WorkResponse>(cloudB, 'revise_work', revision);
  assert.equal(revised.work.id, first.work.id);
  assert.equal(revised.work.revision, 2);
  const retriedRevision = await call<WorkResponse>(cloudB, 'revise_work', revision);
  assert.equal(retriedRevision.work.revision, 2);
  assert.equal(retriedRevision.inserted, false);
  await denied(cloudA, 'revise_work', { ...revision, requestKey: randomUUID(), request: 'This stale editor must not overwrite the new requirement.' });
  await denied(cloudB, 'revise_work', { ...revision, request: 'This reuse of the delivery ID must not change the saved request.' });
  const before = await (await h.request(`/api/workspaces/${first.work.id}`)).json() as { work: PublicWork; runs: WorkRun[] };
  assert.equal(before.work.revisions.at(-1)?.request, revision.request);
  const eventIds = before.runs.map(run => run.eventId).sort();

  await h.restart();
  const after = await (await h.request(`/api/workspaces/${first.work.id}`)).json() as { work: PublicWork; runs: WorkRun[] };
  assert.equal(after.work.id, first.work.id);
  assert.equal(after.work.revision, 2);
  assert.deepEqual(after.work.revisions, before.work.revisions);
  assert.deepEqual(after.runs.map(run => run.eventId).sort(), eventIds, 'Restart must not duplicate queued work');
  const cloudC = await h.connect();
  const recovered = await call<WorkResponse>(cloudC, 'inspect_work', { workId: first.work.id });
  assert.equal(recovered.work.revision, 2);
  const listed = await (await h.request(`/api/workspaces?${new URLSearchParams({ scopeKey: h.scopeKeys[0]! })}`)).json() as { works: PublicWork[] };
  assert.deepEqual(listed.works.map(work => work.id), [first.work.id]);
});

test('workspace acceptance: browser CSRF and MCP project/read-only grants apply to every handoff operation', async t => {
  const h = await harness(t), workA = await h.create('Visible work'), workB = await h.create('Other project work', 1);
  assert.equal((await fetch(h.base + '/api/workspaces')).status, 401);
  assert.equal((await fetch(h.base + `/api/workspaces/${workA.id}`)).status, 401);
  assert.equal((await fetch(h.base + `/api/workspaces/${workA.id}/artifacts/${randomUUID()}/content`)).status, 401);
  const noCsrf = await fetch(h.base + `/api/workspaces/${workA.id}/revisions`, {
    method: 'POST', headers: { cookie: h.headers.cookie!, origin: h.base, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: 1, requestKey: randomUUID(), request: 'Reject this CSRF attempt.' }),
  });
  assert.equal(noCsrf.status, 403);
  const cloud = await h.connect(), readOnly = await h.connect(undefined, 0, true);
  await denied(cloud, 'inspect_work', { workId: workB.id });
  await denied(cloud, 'revise_work', { workId: workB.id, expectedRevision: 1, requestKey: randomUUID(), request: 'Denied across projects.' });
  await denied(cloud, 'handoff_work', h.plan('Denied project', 1));
  const visible = await call<{ works: PublicWork[] }>(cloud, 'inspect_work', {});
  assert.deepEqual(visible.works.map(work => work.id), [workA.id]);
  await call<WorkResponse>(readOnly, 'inspect_work', { workId: workA.id });
  await denied(readOnly, 'revise_work', { workId: workA.id, expectedRevision: 1, requestKey: randomUUID(), request: 'Read-only mutation denied.' });
  await denied(readOnly, 'resume_work', { workId: workA.id, expectedRevision: 1, requestKey: randomUUID(), evidence: 'No authority.', taskIds: ['implement'] });
  const unchanged = await (await h.request(`/api/workspaces/${workA.id}`)).json() as WorkResponse;
  assert.equal(unchanged.work.revision, 1);
});

test('project queue survives restart; only a browser operator may reprioritize and inspect competing work', async t => {
  const h = await harness(t), client = await h.connect();
  const normal = await h.create('Standard assignment'), input = { ...h.plan('Background assignment'), priority: 'background' };
  const other = await h.create('Different project', 1);
  type Queued = WorkResponse & { work: { queue: { waiting: number; position: number; priority: string; version: number; capacity: { reason: string } } } };
  const inspect = async (id: string) => (await h.request(`/api/workspaces/${id}`)).json() as Promise<Queued>;
  const { work: background } = await (await h.request('/api/workspaces', input)).json() as Queued;
  assert.equal(background.queue.position, 2); assert.equal(background.queue.priority, 'background');
  assert.equal(background.queue.capacity.reason, 'unavailable');
  assert.equal((await inspect(other.id)).work.queue.waiting, 1);
  assert.equal((await h.request('/api/workspaces', { ...input, priority: 'high' })).status, 409);
  await denied(client, 'handoff_work', { ...h.plan('Client cannot jump the queue'), priority: 'high' });
  assert.equal('queue' in (await call<WorkResponse>(client, 'inspect_work', { workId: normal.id })).work, false);
  const route = `/api/workspaces/${background.id}/priority`;
  const edit = { expectedRevision: 1, expectedVersion: background.queue.version, requestKey: randomUUID(), priority: 'high' };
  const noCsrf = { ...h.headers }; delete noCsrf['x-csrf-token'];
  assert.equal((await fetch(h.base + route, { method: 'POST', headers: noCsrf, body: JSON.stringify(edit) })).status, 403);
  assert.equal((await h.request(route, { ...edit, priority: 'unlimited' })).status, 400);
  const saved = await (await h.request(route, edit)).json() as Queued;
  assert.equal(saved.inserted, true); assert.equal(saved.work.queue.position, 1);
  assert.equal((await inspect(normal.id)).work.queue.position, 2);
  assert.equal((await h.request(route, { ...edit, priority: 'normal', requestKey: randomUUID() })).status, 409);
  await h.restart();
  const replay = await (await h.request(route, edit)).json() as Queued;
  assert.equal(replay.inserted, false); assert.equal(replay.work.queue.priority, 'high'); assert.equal(replay.work.queue.position, 1);
  assert.equal(replay.work.usage.runs, 0); assert.equal(replay.work.revision, 1);
  assert.equal(replay.work.history.filter(item => item.kind === 'priority_changed').length, 1);
  const peer = await protocolPeer(t, h);
  for (const [index, id] of [background.id, normal.id, background.id, normal.id].entries()) {
    const run = await waitFor(() => peer.runs[index]);
    assert.equal(run.work?.workId, id); assert.equal(run.work?.delivery, index >= 2);
    peer.complete(run, verifiedResult(run, id));
  }
  await settled(h, normal.id, 'completed'); await settled(h, background.id, 'completed');
  assert.equal((await h.request(route, { ...edit, expectedVersion: replay.work.queue.version, requestKey: randomUUID() })).status, 409);
});

test('workspace acceptance: a handoff credential remains confined to one work even within the same project', async t => {
  const h = await harness(t), work = await h.create('Shared work'), sibling = await h.create('Private sibling work');
  const issued = await h.request(`/api/workspaces/${work.id}/access-token`, { name: 'Second cloud assistant', expiresDays: 1 });
  assert.ok([200, 201].includes(issued.status), await issued.clone().text());
  const grant = await issued.json() as { token: string; tokenId: string; workId: string };
  assert.equal(grant.workId, work.id);
  const client = await h.connect(grant.token);
  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(tools.includes('inspect_work'));
  for (const name of ['delegate_run', 'inspect_runs', 'steer_or_reply', 'resolve_approval', 'list_runners', 'handoff_work']) assert.equal(tools.includes(name), false, name);
  const listing = await call<{ works: PublicWork[] }>(client, 'inspect_work', {});
  assert.deepEqual(listing.works.map(item => item.id), [work.id]);
  await denied(client, 'inspect_work', { workId: sibling.id });
  await denied(client, 'revise_work', { workId: sibling.id, expectedRevision: 1, requestKey: randomUUID(), request: 'Unrelated work must stay private.' });
  await denied(client, 'delegate_run', { scope_key: work.scopeKey, prompt: 'Must not obtain general project execution.' });
  await denied(client, 'handoff_work', h.plan('Must not create a new work'));
  const revised = await call<WorkResponse>(client, 'revise_work', { workId: work.id, expectedRevision: 1, requestKey: randomUUID(), request: 'Continue this exact work with the saved context.' });
  assert.equal(revised.work.revision, 2);
  assert.equal(revised.work.id, work.id);
  const detail = await (await h.request(`/api/workspaces/${work.id}`)).json() as WorkResponse;
  assert.equal(JSON.stringify(detail).includes(grant.token), false, 'Reusable credentials must not enter shared work records');

  const token = h.server.store.tokenByHash(hash(grant.token)) as ClientToken;
  assert.ok(token);
  h.server.store.revokeFamily(token.family);
  await client.callTool({ name: 'inspect_work', arguments: { workId: work.id } }).then(
    response => assert.equal(response.isError, true, 'An existing MCP connection must recheck revoked credentials'),
    error => assert.match(String(error), /401|403|revok|unauthor|invalid.*token/i),
  );
});

// A deterministic protocol peer tests the real Server/HTTP/MCP receipt path.
// It does not invoke a model, execute verification commands or claim live-client acceptance.
async function protocolPeer(t: TestContext, h: Awaited<ReturnType<typeof harness>>, harnesses: Array<'claude' | 'codex' | 'pi'> = ['codex'], reviews = false, planning = false, incremental = false, failover = false) {
  const deviceId = h.devices[0]!, token = randomUUID();
  const device = h.server.store.get<Device>('devices', deviceId)!;
  device.tokenHash = hash(token); h.server.store.put('devices', deviceId, device);
  const socket = new WebSocket(h.base.replace(/^http/, 'ws') + '/runner', {
    headers: { authorization: `Bearer ${token}`, 'X-Device-ID': deviceId },
  });
  t.after(() => socket.terminate());
  const runs: RunExecute[] = [], all: Array<Record<string, any>> = [], bases = new Map<string, WorkspaceGitReceipt>();
  const send = (frame: unknown) => socket.send(JSON.stringify(frame));
  socket.on('message', data => {
    const frame = JSON.parse(data.toString()); all.push(frame);
    if (frame.type === 'welcome' || frame.type === 'permissions') send({
      type: 'permissions_applied', revision: frame.permissions.revision,
      projects: frame.permissions.projects.map((project: Record<string, unknown>) => ({
        id: project.id, name: project.name, readOnly: project.readOnly, commandMode: project.commandMode,
        filesystemScope: project.filesystemScope, allowGitWrite: project.allowGitWrite,
        allowGitNetwork: project.allowGitNetwork, allowGitPush: project.allowGitPush, commands: [],
      })),
    });
    if (frame.type === 'run.execute') {
      runs.push(frame);
      const base = frame.work ? protocolBase(frame, bases) : undefined;
      send({ type: 'run.init_ack', eventId: frame.eventId, sessionId: frame.sessionId,
        worktreePath: frame.worktreePath ?? path.join(h.protocolWorktree, frame.sessionId), branchName: frame.branchName ?? `acceptance-${frame.sessionId}`,
        ...(base ? { workBase: base } : {}) });
    }
  });
  await once(socket, 'open');
  send({ type: 'hello', protocol: RUNNER_PROTOCOL, name: 'Workspace protocol acceptance', platform: process.platform,
    version: 'fixture', instanceId: randomUUID(), projects: [], capabilities: [LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, ...(reviews ? [LOCAL_WORKSPACE_REVIEW_CAPABILITY] : []), ...(planning ? [LOCAL_WORKSPACE_PLANNING_CAPABILITY] : []), ...(incremental ? [LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY] : []), ...(failover ? [LOCAL_WORKSPACE_FAILOVER_CAPABILITY] : [])] });
  await waitFor(() => all.some(frame => frame.type === 'welcome'));
  await waitFor(() => h.server.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  send({ type: 'runner.hello', runnerId: deviceId, platform: process.platform,
    harnesses: harnesses.map(kind => ({ kind, executablePath: process.execPath, version: 'acceptance-fixture' })), workspaces: { workspace: h.root } });
  await waitFor(() => harnesses.every(kind => h.server.hub.localHarnessInfo(deviceId)?.harnesses.includes(kind)));
  const complete = (frame: RunExecute, result: WorkResult, outcome: 'completed' | 'failed' | 'cancelled' = 'completed', workMetrics?: WorkRun['metrics']) => {
    const output = result.status === 'completed' ? protocolOutput(frame, protocolBase(frame, bases)) : undefined;
    if (output) bases.set(output.commitOid, output);
    send({
      type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId,
      outcome, finalText: 'Structured acceptance fixture receipt', workResult: result, workMetrics,
      ...(frame.work?.reviewOnly ? { memoryIndex: 'Stale reviewer memory' } : {}),
      ...(output ? { workOutput: output } : {}),
    });
  };
  return { runs, send, complete, all };
}

// These are authenticated protocol fixture receipts, not claims that Git ran in this peer.
// Real Runner/Git composition is covered separately by the registered-worktree integration tests.
function protocolSource(snapshot: WorkspaceGitReceipt) {
  const { ref, commitOid, treeOid, manifestDigest } = snapshot;
  return { ref, commitOid, treeOid, manifestDigest };
}
function protocolSnapshot(ref: string, manifest: Record<string, unknown>): WorkspaceGitReceipt {
  const manifestDigest = hash(JSON.stringify(manifest));
  return { ref, manifest, treeOid: String(manifest.treeOid), manifestDigest, commitOid: hash('commit:' + manifestDigest).slice(0, 40) };
}
function protocolBase(frame: RunExecute, bases: Map<string, WorkspaceGitReceipt>) {
  assert.ok(frame.work);
  if (frame.work.base) return frame.work.base;
  const key = `${frame.work.workId}:${frame.work.revision}`;
  let base = bases.get(key);
  if (!base) {
    const treeOid = bases.get(frame.work.baseCommit ?? '')?.treeOid ?? hash(`base-tree:${frame.work.baseCommit ?? frame.work.workId}`).slice(0, 40);
    base = protocolSnapshot(`refs/homeagent/workspaces/${frame.work.workId}/r${frame.work.revision}/base`, {
      version: 1, kind: 'base', workId: frame.work.workId, revision: frame.work.revision, treeOid,
      base: { commitOid: frame.work.baseCommit ?? '1'.repeat(40), treeOid },
    });
    bases.set(key, base);
  }
  return base;
}
function protocolOutput(frame: RunExecute, base: WorkspaceGitReceipt) {
  assert.ok(frame.work);
  const { workId, revision, taskId, executionId } = frame.work;
  let input = base;
  if (frame.work.inputs.length) {
    const sources = frame.work.inputs.map(item => ({ ...protocolSource(item), taskId: item.manifest.taskId, executionId: item.manifest.executionId }));
    const treeOid = frame.work.inputs.length === 1 ? frame.work.inputs[0]!.treeOid : hash(JSON.stringify(sources)).slice(0, 40);
    input = protocolSnapshot(`refs/homeagent/workspaces/${workId}/r${revision}/compositions/${hash(JSON.stringify(sources))}`, {
      version: 1, kind: 'composition', workId, revision, treeOid, base: protocolSource(base), sources,
    });
  }
  return protocolSnapshot(`refs/homeagent/workspaces/${workId}/r${revision}/tasks/${taskId}/executions/${executionId}`, {
    version: 1, kind: 'task', workId, revision, taskId, executionId,
    treeOid: frame.work.reviewOnly || frame.work.planOnly ? input.treeOid : hash(`${executionId}:${taskId}`).slice(0, 40), base: protocolSource(base), input: protocolSource(input),
  });
}

function verifiedResult(frame: RunExecute, html: string, conditions = ['preview']): WorkResult {
  assert.ok(frame.work, 'The assigned run must carry the durable work identity');
  const content = Buffer.from(html), output = 'Protocol fixture: verification succeeded';
  return {
    workId: frame.work.workId, revision: frame.work.revision, taskId: frame.work.taskId,
    status: 'completed', summary: 'Captured result and command verification receipt', questions: [],
    artifacts: [{ path: 'preview.html', title: 'Preview', mediaType: 'text/html', contentBase64: content.toString('base64'), bytes: content.length, sha256: hash(html) }],
    evidence: [{ id: 'check', conditionIds: conditions, summary: 'Protocol verification receipt', kind: 'command', passed: true,
      sha256: hash(output), command: { executable: 'verify-preview', args: [], exitCode: 0, output } }],
  };
}

async function settled(h: Awaited<ReturnType<typeof harness>>, id: string, status: PublicWork['status']) {
  return waitFor(async () => {
    const response = await h.request(`/api/workspaces/${id}`);
    assert.equal(response.status, 200);
    const detail = await response.json() as WorkResponse;
    return detail.work.status === status ? detail.work : undefined;
  }, 15_000);
}

test('workspace acceptance: project lessons survive restart but stay operator-only and require an exact command in the same project', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h);
  const source = await h.create('Private source title'), path = `/api/workspaces/${source.id}/lessons`;
  const first = await waitFor(() => peer.runs[0]); peer.complete(first, verifiedResult(first, 'source'));
  const final = await waitFor(() => peer.runs[1]);
  const body = { requestKey: randomUUID(), expectedRevision: 1, deliveryRunId: final.eventId,
    conditionId: 'preview', kind: 'environment', note: 'Check the preview locale before rendering.' };
  assert.equal((await h.request(path, body)).status, 409, 'an unfinished final check cannot be a source');
  peer.complete(final, verifiedResult(final, 'published'));
  await settled(h, source.id, 'completed');
  assert.equal((await h.request(path, { ...body, deliveryRunId: first.eventId })).status, 409);
  assert.equal((await h.request(path, { ...body, expectedRevision: 2 })).status, 409);
  assert.equal((await h.request(path, { ...body, note: '中'.repeat(401) })).status, 400);
  const noCsrf = { ...h.headers }; delete noCsrf['x-csrf-token'];
  assert.equal((await fetch(h.base + path, { method: 'POST', headers: noCsrf, body: JSON.stringify(body) })).status, 403);
  const receipt = { id: body.requestKey, inserted: true, active: true };
  assert.deepEqual(await (await h.request(path, body)).json(), receipt);
  assert.equal((await h.request(path, { ...body, note: 'different' })).status, 409);
  assert.equal((await h.request(path, { ...body, requestKey: randomUUID() })).status, 409);
  await h.restart();
  assert.deepEqual(await (await h.request(path, body)).json(), { ...receipt, inserted: false });
  const inspect = async (id: string) => (await h.request(`/api/workspaces/${id}`)).json() as Promise<{
    projectLessons?: { eligible: string[]; enabled: boolean; entries: Array<{ note: string; selected: boolean }> };
  }>;
  const { projectLessons } = await inspect(source.id);
  assert.deepEqual(projectLessons?.eligible, ['preview']);
  assert.equal(projectLessons?.entries[0]?.note, body.note);
  const cloud = await h.connect();
  await denied(cloud, 'handoff_work', { ...h.plan('Do not enable from MCP'), useProjectLessons: true });
  const external = await call<WorkResponse>(cloud, 'inspect_work', { workId: source.id });
  assert.ok(!('projectLessons' in external)); assert.ok(!JSON.stringify(external).includes(body.note));
  assert.ok(!JSON.stringify(h.server.store.audits(100)).includes(body.note));
  const createOpted = async (title: string, project = 0, args: string[] = []) => {
    const plan = h.plan(title, project);
    const response = await h.request('/api/workspaces', { ...plan, useProjectLessons: true,
      acceptanceConditions: [{ ...plan.acceptanceConditions[0], command: { executable: 'verify-preview', args } }] });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json() as WorkResponse).work.id;
  };
  const other = await createOpted('Same path, different device', 1);
  assert.deepEqual((await inspect(other)).projectLessons?.entries, []);
  assert.equal((await h.request(`/api/workspaces/${other}/lessons/${receipt.id}/revoke`, {})).status, 404);
  const withdrawn = { ...body, requestKey: randomUUID(), note: 'This was withdrawn while offline.' };
  assert.equal((await h.request(path, withdrawn)).status, 200);
  const next = await createOpted('New work');
  await h.restart();
  assert.equal((await inspect(next)).projectLessons?.entries.filter(item => item.selected).length, 2);
  assert.equal((await h.request(`/api/workspaces/${next}/lessons/${withdrawn.requestKey}/revoke`, {})).status, 200);
  const scoped = await (await h.request(`/api/workspaces/${next}/access-token`, { name: 'Work-only', expiresDays: 1 })).json() as { token: string };
  const delegated = await call<WorkResponse>(await h.connect(scoped.token), 'inspect_work', { workId: next });
  assert.ok(!JSON.stringify(delegated).includes(body.note)); assert.ok(!('projectLessons' in delegated));
  const resumed = await protocolPeer(t, h);
  const writer = await waitFor(() => resumed.runs[0]);
  assert.equal(writer.work?.workId, next); assert.ok(writer.prompt.includes(body.note));
  assert.ok(!writer.prompt.includes(withdrawn.note), 'revoking a selected note before dispatch must take effect');
  assert.doesNotMatch(writer.prompt, /Private source title|Protocol fixture: verification succeeded/);
  resumed.complete(writer, verifiedResult(writer, 'new'));
  const verify = await waitFor(() => resumed.runs[1]);
  assert.equal(verify.work?.delivery, true); assert.ok(!verify.prompt.includes(body.note));
  resumed.complete(verify, verifiedResult(verify, 'verified again'));
  const delivered = await settled(h, next, 'completed');
  assert.ok(delivered.evidence.some(item => item.runId === verify.eventId && item.passed));
  const changed = await createOpted('Different arguments', 0, ['--different']);
  assert.equal((await inspect(changed)).projectLessons?.entries[0]?.selected, false);
  const different = await waitFor(() => resumed.runs[2]);
  assert.equal(different.work?.workId, changed); assert.ok(!different.prompt.includes(body.note));
  const completeDifferent = (frame: RunExecute) => {
    const result = verifiedResult(frame, 'different arguments');
    result.evidence[0]!.command!.args = ['--different'];
    resumed.complete(frame, result);
  };
  completeDifferent(different); completeDifferent(await waitFor(() => resumed.runs[3]));
  await settled(h, changed, 'completed');
  const stop = `${path}/${receipt.id}/revoke`;
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await (await h.request(stop, {})).json(), { id: receipt.id, active: false });
  assert.deepEqual(await (await h.request(path, body)).json(), { ...receipt, inserted: false, active: false });
  assert.deepEqual((await inspect(next)).projectLessons?.entries, []);
  const scope = h.server.runtime.store.getScope(source.scopeKey)!;
  h.server.runtime.store.upsertScope({ ...scope, enabled: false });
  assert.equal((await inspect(next)).projectLessons, undefined);
  assert.equal((await h.request(path, body)).status, 409);
});

test('workspace acceptance: economy pauses before an unfunded correction; only a guarded browser increase can continue it', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'pi'], true), cloud = await h.connect();
  const plan = h.plan('Budgeted review');
  const { work } = await call<WorkResponse>(cloud, 'handoff_work', { ...plan,
    tasks: [{ ...plan.tasks[0], reviewHarness: 'pi' }],
    preferences: { economy: true, preferredHarness: 'codex', allowedHarnesses: ['codex', 'pi'], maxRuns: 3 } });
  const writer = await waitFor(() => peer.runs[0]); peer.complete(writer, verifiedResult(writer, 'before'));
  const review = await waitFor(() => peer.runs[1]);
  assert.equal(review.work?.reviewOnly, true); assert.equal(review.harness, 'pi');
  const verdict = verifiedResult(review, 'before', []);
  verdict.evidence = [{ id: 'file', conditionIds: [], summary: 'Checked original output', kind: 'file',
    passed: true, path: 'preview.html', sha256: hash('before') }];
  verdict.review = { verdict: 'changes_requested', findings: ['Fix the total'] };
  peer.complete(review, verdict);
  const stopped = await settled(h, work.id, 'budget_exhausted');
  assert.equal(stopped.usage.runs, 2); assert.equal(stopped.published, undefined);
  const route = `/api/workspaces/${work.id}/budget`, body = { requestKey: randomUUID(), expectedRevision: 1, expectedMaxRuns: 3, expectedRuns: 2, maxRuns: 4 };
  const noCsrf = { ...h.headers }; delete noCsrf['x-csrf-token'];
  assert.equal((await fetch(h.base + route, { method: 'POST', headers: noCsrf, body: JSON.stringify(body) })).status, 403);
  assert.equal((await h.request(route, { ...body, expectedRuns: 1 })).status, 409);
  assert.equal((await h.request(route, { ...body, maxRuns: 2 })).status, 400);
  await denied(cloud, 'revise_work', { requestKey: randomUUID(), workId: work.id, expectedRevision: 1,
    request: 'Raise cap without the operator', preferences: { ...stopped.preferences, maxRuns: 6 } });
  assert.equal(peer.runs.length, 2);
  await h.restart();
  const recovered = await call<{ work: PublicWork & { runBudget: { spare: number } } }>(await h.connect(), 'inspect_work', { workId: work.id });
  assert.equal(recovered.work.runBudget.spare, -1);
  await workReceipt(await h.request(route, body));
  const replay = await workReceipt(await h.request(route, body), { inserted: false });
  assert.equal(replay.revision, 1); assert.equal(replay.preferences.maxRuns, 4);
  const resumed = await protocolPeer(t, h, ['codex', 'pi'], true);
  const fix = await waitFor(() => resumed.runs[0]);
  assert.match(fix.work!.taskId, /^integrate_/); assert.match(fix.prompt, /Fix the total/);
  resumed.complete(fix, verifiedResult(fix, 'fixed'));
  const delivery = await waitFor(() => resumed.runs[1]); assert.equal(delivery.work?.delivery, true);
  resumed.complete(delivery, verifiedResult(delivery, 'verified'));
  const done = await settled(h, work.id, 'completed');
  assert.equal(done.usage.runs, 4); assert.equal(done.revision, 1);
  assert.equal(done.history.filter(item => item.kind === 'budget_increased').length, 1);
  assert.equal(done.tasks.find(task => task.reviewFor)?.attempts, 1);
});

test('workspace acceptance: goal-only MCP handoff plans once, isolates parallel roots, serializes overlapping paths and verifies the actual delivery', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex'], true, true), cloud = await h.connect();
  const input = { scopeKey: h.scopeKeys[0]!, requestKey: randomUUID(), goal: 'Build an export page', planning: {} };
  assert.equal(h.server.runtime.state().scopeEngines.find(item => item.scopeKey === input.scopeKey)?.planningAvailable, true);
  const handoff = (await cloud.listTools()).tools.find(tool => tool.name === 'handoff_work')!;
  assert.deepEqual(handoff.inputSchema.required, ['scopeKey', 'requestKey', 'goal'], 'discovery must not require server-supplied defaults');
  assert.ok(handoff.inputSchema.properties?.planning);
  const runners = await call<Array<{ scopes: Array<{ scope_key: string; planningAvailable: boolean }> }>>(cloud, 'list_runners', {});
  assert.equal(runners.flatMap(item => item.scopes).find(item => item.scope_key === input.scopeKey)?.planningAvailable, true);
  const { work } = await call<WorkResponse>(cloud, 'handoff_work', input);
  const planner = await waitFor(() => peer.runs[0]);
  assert.equal(planner.work?.planOnly, true); assert.equal(planner.readOnly, true);
  assert.equal(planner.work?.automation, undefined); assert.deepEqual(planner.work?.declaredChecks, []);
  assert.equal(planner.work?.taskId, '__plan'); assert.deepEqual(planner.work.inputs, []);
  assert.match(planner.prompt, /Build an export page/); assert.equal(work.acceptanceConditions[0]?.verification, 'artifact');
  const requestId = randomUUID();
  peer.send({ type: 'run.bridge_request', eventId: planner.eventId, sessionId: planner.sessionId, scopeKey: planner.scopeKey,
    requestId, action: { kind: 'delegate_peer', targetHarness: 'codex', prompt: 'Bypass the planner' } });
  const denied = await waitFor(() => peer.all.find(item => item.type === 'run.bridge_response' && item.requestId === requestId));
  assert.equal(denied.ok, false);
  assert.equal(peer.runs.length, 1);
  const proposal: WorkResult = { workId: work.id, revision: 1, taskId: '__plan', status: 'completed', summary: 'Build data and UI separately',
    modules: [
      { id: 'data', title: 'Export data', instructions: 'Define format', writePaths: ['src/data'], dependsOn: [], conditionIds: [] },
      { id: 'csv', title: 'CSV', instructions: 'Write CSV', writePaths: ['src/data/export.ts'], dependsOn: [], conditionIds: [] },
      { id: 'page', title: 'Export page', instructions: 'Write page', writePaths: ['preview.html'], dependsOn: [], conditionIds: ['goal'] },
    ], evidence: [], artifacts: [], questions: [] };
  peer.complete(planner, proposal);
  const data = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'data'));
  const page = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'page'));
  assert.notEqual(data.sessionId, page.sessionId); assert.equal(peer.runs.length, 3);
  assert.deepEqual(data.work?.writePaths, ['src/data']); assert.deepEqual(page.work?.inputs, []);
  assert.equal(data.work?.base?.treeOid, page.work?.base?.treeOid);
  assert.equal((await call<WorkResponse>(cloud, 'handoff_work', input)).inserted, false);
  const snapshot = await call<{ revisionPlans: Array<{ plan: { generatedPlan: { modules: unknown[] } } }> }>(cloud, 'inspect_work', { workId: work.id });
  assert.equal(snapshot.revisionPlans[0]!.plan.generatedPlan.modules.length, 3);
  peer.complete(data, { ...verifiedResult(data, 'schema', []), summary: 'data contract: format v1' });
  const csv = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'csv'));
  assert.deepEqual(csv.work?.inputs.map(item => item.manifest.taskId), ['data']); assert.match(csv.prompt, /data contract: format v1/);
  const fileResult = (run: RunExecute, text: string) => ({ ...verifiedResult(run, text, []), evidence: [{
    id: 'export', conditionIds: ['goal'], kind: 'file' as const, summary: 'Export page', path: 'preview.html', sha256: hash(text), passed: true,
  }] });
  peer.complete(page, fileResult(page, 'interface')); peer.complete(csv, verifiedResult(csv, 'csv', []));
  const delivery = await waitFor(() => peer.runs.find(run => run.work?.delivery));
  assert.deepEqual(delivery.work?.inputs.map(item => item.manifest.taskId), ['csv', 'page']);
  assert.deepEqual(delivery.work?.writePaths, ['src/data', 'src/data/export.ts', 'preview.html']);
  peer.complete(delivery, fileResult(delivery, 'candidate'));
  const pending = await settled(h, work.id, 'blocked');
  assert.equal(pending.published, undefined); assert.equal(pending.usage.runs, 5);
  const response = await h.request(`/api/workspaces/${work.id}/decisions/${pending.decisions.find(item => item.acceptance)!.id}/resolve`,
    { expectedRevision: 1, requestKey: randomUUID(), answer: '确认通过' });
  const receipt = await workReceipt(response);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.delivery?.runId, delivery.eventId);
  const accepted = await settled(h, work.id, 'completed');
  await call(cloud, 'revise_work', { workId: work.id, requestKey: randomUUID(), expectedRevision: 1, request: 'Change one label' });
  const revised = await waitFor(() => peer.runs.find(run => run.work?.revision === 2));
  assert.equal(revised.work?.planOnly, true); assert.equal(revised.work?.baseCommit, accepted.published?.commitOid);
  assert.match(revised.prompt, /Change one label/);
  assert.equal(revised.work?.incrementalCandidates, undefined); assert.doesNotMatch(revised.prompt, /previousDelivery/);
});

test('adaptive MCP routing spreads parallel modules, chooses an independent verifier and pins the next scoped revision', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'pi', 'claude'], true, true, true), cloud = await h.connect();
  const plan = h.plan('Incremental export'), { work } = await call<WorkResponse>(cloud, 'handoff_work', {
    ...plan, tasks: undefined, planning: {}, preferences: { routing: 'adaptive', allowedHarnesses: ['codex', 'pi', 'claude'], maxRuns: 12 },
  });
  const next = (index: number) => waitFor(() => peer.runs[index]);
  const planner = await next(0);
  const proposal: WorkResult = { workId: work.id, revision: 1, taskId: '__plan', status: 'completed', summary: 'Separate modules', modules: [
    { id: 'data', title: 'Data', instructions: 'Prepare data', dependsOn: [], writePaths: ['src/data'], conditionIds: [] },
    { id: 'page', title: 'Page', instructions: 'Prepare page', dependsOn: [], writePaths: ['preview.html'], conditionIds: ['preview'] },
  ], evidence: [], questions: [], artifacts: [] };
  peer.complete(planner, proposal);
  const a = await next(1), b = await next(2);
  assert.notEqual(a.harness, b.harness);
  for (const run of [a, b]) peer.complete(run, verifiedResult(run, 'module', run.work?.taskId === 'page' ? ['preview'] : []));
  const final = await next(3);
  assert.ok(![a.harness, b.harness].includes(final.harness));
  peer.complete(final, verifiedResult(final, 'published'));
  const accepted = await settled(h, work.id, 'completed');
  assert.equal(accepted.tasks.find(task => task.id === '__delivery')?.route?.reason, 'independent');
  const detail = await call<WorkResponse & { runs: WorkRun[] }>(cloud, 'inspect_work', { workId: work.id });
  assert.equal(detail.runs.find(item => item.eventId === b.eventId)?.route?.reason, 'load');
  assert.ok(detail.runs.every(run => !run.sessionId && run.verified === true));
  const settings = { workId: work.id, expectedRevision: 1, requestKey: 'pin-preference', request: 'Change future engine', preferencesOnly: { expectedVersion: 0 },
    preferences: { ...accepted.preferences, preferredHarness: 'pi', model: 'fixture/pi' } };
  const saved = await call<WorkResponse>(cloud, 'revise_work', settings);
  assert.equal(saved.work.preferencesVersion, 1); assert.equal(saved.work.revision, 1); assert.equal(saved.work.status, 'completed');
  assert.equal(peer.runs.length, 4);
  await denied(cloud, 'revise_work', { ...settings, requestKey: 'stale-version' });
  await call(cloud, 'revise_work', { workId: work.id, expectedRevision: 1, requestKey: 'new-label', request: 'Rename the button' });
  const replan = await next(4);
  assert.deepEqual(replan.work?.incrementalCandidates, ['data', 'page']); assert.match(replan.prompt, /previousDelivery/);
  assert.equal(replan.harness, 'pi'); assert.equal(replan.model, 'fixture/pi');
  peer.complete(replan, { ...proposal, revision: 2, modules: undefined, affectedTaskIds: ['page'] });
  const page = await next(5);
  assert.equal(page.work?.taskId, 'page'); assert.deepEqual(page.work.inputs, []); assert.deepEqual(page.work.writePaths, ['preview.html']);
  assert.equal(page.work.base?.treeOid, accepted.published!.treeOid);
  peer.complete(page, verifiedResult(page, 'new page'));
  const final2 = await next(6);
  assert.equal(final2.harness, 'pi'); assert.deepEqual(final2.work?.inputs.map(input => input.manifest.taskId), ['page']);
  assert.deepEqual(final2.work?.writePaths, ['preview.html']); peer.complete(final2, verifiedResult(final2, 'new published version'));
  const done = await settled(h, work.id, 'completed');
  assert.deepEqual(done.incremental?.reusedTaskIds, ['data']); assert.equal(done.usage.runs, 7);
  assert.equal(done.delivery?.runId, final2.eventId);
});

for (const by of ['latency', 'tokens'] as const) test(`adaptive dispatch uses settled ${by} measurements and preserves its explanation across restart`, async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'pi']), client = await h.connect();
  const engines = ['codex', 'pi', 'codex', 'pi'];
  const sources = engines.map((harness, i) => ({ id: `source${i}`, title: `Module ${i}`, instructions: 'Supply a preview component', harness }));
  const { work } = await call<WorkResponse>(client, 'handoff_work', {
    ...h.plan('Measured scheduling'), preferences: { routing: 'adaptive', allowedHarnesses: ['codex', 'pi'], maxConcurrentTasks: 1, maxRuns: 6 },
    tasks: [...sources, { id: 'combine', title: 'Combine', instructions: 'Combine the components', dependsOn: sources.map(item => item.id), conditionIds: ['preview'] }],
  });
  for (const [i, harness] of engines.entries()) {
    const run = await waitFor(() => peer.runs[i]);
    assert.equal(run.harness, harness, 'explicit assignments must win even once a history exists');
    peer.complete(run, verifiedResult(run, `component${i}`, []), 'completed', {
      kind: 'adapter', adapterMs: by === 'latency' && harness === 'pi' ? 1100 : 4000, promptBytes: 3500,
      usage: { inputTokens: by === 'tokens' && harness === 'pi' ? 800 : 2100, outputTokens: 100 },
    });
  }
  const chosen = await waitFor(() => peer.runs[4]);
  assert.equal(chosen.harness, 'pi'); assert.equal(chosen.work?.taskId, 'combine');
  assert.doesNotMatch(chosen.prompt, /medianMs|medianTokens|promptBytes|selection":/);
  const selected = h.server.runtime.workspaces.store.run(chosen.eventId)!.route!;
  assert.equal(selected.reason, by); assert.equal(selected.selection?.by, by);
  assert.deepEqual(selected.selection?.candidates.map(item => [item.harness, item.passed, item.measured]), [['codex', 2, 2], ['pi', 2, 2]]);
  assert.deepEqual(h.server.runtime.workspaces.store.route(chosen.eventId, ['pi', 'codex'], 'pi'), selected);
  peer.complete(chosen, verifiedResult(chosen, 'combined'), 'completed', {
    kind: 'adapter', adapterMs: 90000, promptBytes: 3800, usage: { inputTokens: 50000, outputTokens: 500 },
  });
  const final = await waitFor(() => peer.runs[5]);
  assert.equal(final.work?.delivery, true);
  peer.complete(final, verifiedResult(final, 'published'));
  const settledWork = await settled(h, work.id, 'completed');
  assert.equal(settledWork.usage.runs, 6, 'the policy must not dispatch exploratory calls');
  await h.restart();
  const saved = await call<WorkResponse & { runs: WorkRun[] }>(await h.connect(), 'inspect_work', { workId: work.id });
  assert.deepEqual(saved.work.tasks.find(item => item.id === 'combine')?.route, selected);
  assert.deepEqual(saved.runs.find(run => run.eventId === chosen.eventId)?.route, selected);
});

test('workspace acceptance: a Runner without planning support receives no writable fallback', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h);
  const input = { scopeKey: h.scopeKeys[0], requestKey: randomUUID(), goal: 'Do not downgrade', planning: {} };
  const response = await h.request('/api/workspaces', input);
  assert.equal(response.status, 201);
  const work = await settled(h, (await response.json() as WorkResponse).work.id, 'stalled');
  assert.match(work.tasks[0]!.lastFailure!, /Upgrade/);
  assert.equal(peer.runs.length, 0);
});

test('workspace acceptance: a scoped but older Runner must not receive direct delivery as an ordinary writer', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex'], true, true, true);
  const plan = h.plan('Direct result');
  const scope = h.server.runtime.state().scopeEngines.find(item => item.scopeKey === plan.scopeKey)!;
  assert.equal(scope.planningAvailable, true); assert.equal(scope.directDeliveryAvailable, false);
  const response = await h.request('/api/workspaces', { ...plan, directDelivery: true,
    acceptanceConditions: [{ id: 'preview', text: 'File exists', verification: 'artifact', artifactPath: 'preview.html' }],
    tasks: [{ ...plan.tasks[0], conditionIds: ['preview'], writePaths: ['preview.html'] }] });
  assert.equal(response.status, 201, await response.clone().text());
  const work = await settled(h, (await response.json() as WorkResponse).work.id, 'stalled');
  assert.match(work.tasks[0]!.lastFailure!, /Upgrade.*direct/i);
  assert.equal(peer.runs.length, 0); assert.equal(work.published, undefined);
});

test('MCP correction rechecks retain the reviewer after a budget pause and restart, without delegating delivery authority', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'claude'], true), client = await h.connect();
  const spec = h.plan('Recheck before releasing a dependent');
  const preferences = { ...spec.preferences, recheckFixes: true, allowedHarnesses: ['codex', 'claude'], maxRuns: 5 };
  await denied(client, 'handoff_work', { ...spec, preferences });
  const { work } = await call<WorkResponse>(client, 'handoff_work', {
    ...spec, preferences, tasks: [{ ...spec.tasks[0], reviewHarness: 'claude' },
      { id: 'consumer', title: 'Consume', instructions: 'Use the output', dependsOn: ['implement'] }],
  });
  const vote = (frame: RunExecute, text: string, pass = false) => {
    const receipt = verifiedResult(frame, text, []);
    receipt.review = pass ? { verdict: 'pass' } : { verdict: 'changes_requested', findings: ['Missing header'] };
    receipt.evidence = [{ id: pass ? 'finding_1' : 'source', kind: 'file', conditionIds: [], passed: true,
      path: 'preview.html', sha256: hash(text), summary: pass ? 'Header present' : 'Header absent' }];
    return receipt;
  };
  const first = await waitFor(() => peer.runs[0]); peer.complete(first, verifiedResult(first, 'draft'));
  const review = await waitFor(() => peer.runs[1]); peer.complete(review, vote(review, 'draft'));
  const paused = await settled(h, work.id, 'budget_exhausted');
  assert.equal(paused.usage.runs, 2); assert.equal(peer.runs.length, 2);
  assert.ok(paused.tasks.some(task => task.recheckOf === review.work?.taskId));
  await h.restart();
  const cloud = await h.connect();
  await denied(cloud, 'revise_work', { workId: work.id, expectedRevision: 1, requestKey: randomUUID(),
    request: 'Skip mandatory checks', preferences: { ...preferences, recheckFixes: undefined } });
  const increased = await h.request(`/api/workspaces/${work.id}/budget`, { requestKey: randomUUID(), expectedRevision: 1,
    expectedMaxRuns: 5, expectedRuns: 2, maxRuns: 6 });
  assert.equal((await workReceipt(increased)).preferences.maxRuns, 6);
  const resumed = await protocolPeer(t, h, ['codex', 'claude'], true);
  const fix = await waitFor(() => resumed.runs[0]); assert.match(fix.work!.taskId, /^integrate_/);
  resumed.complete(fix, { ...verifiedResult(fix, 'fixed'), summary: 'The header is restored' });
  const check = await waitFor(() => resumed.runs[1]);
  assert.equal(check.harness, 'claude'); assert.ok(check.readOnly && check.work?.reviewOnly);
  assert.notEqual(check.sessionId, review.sessionId); assert.notEqual(check.sessionId, fix.sessionId);
  assert.equal(check.work.automation, undefined); assert.deepEqual(check.work.declaredChecks, []);
  assert.deepEqual(check.work.inputs.map(item => item.manifest.taskId), [fix.work!.taskId]);
  assert.match(check.prompt, /finding_1/); assert.match(check.prompt, /Missing header/);
  resumed.complete(check, vote(check, 'fixed', true));
  const consumer = await waitFor(() => resumed.runs[2]);
  assert.equal(consumer.work?.taskId, 'consumer');
  assert.deepEqual(consumer.work.inputs.map(item => item.manifest.taskId), [check.work.taskId]);
  assert.match(consumer.prompt, /The header is restored/); assert.doesNotMatch(consumer.prompt, /Missing header/);
  resumed.complete(consumer, verifiedResult(consumer, 'consumer', []));
  const final = await waitFor(() => resumed.runs[3]);
  const current = await call<{ work: PublicWork & { reviewQuality: { confirmed: number; score: number } } }>(cloud, 'inspect_work', { workId: work.id });
  assert.equal(current.work.reviewQuality.confirmed, 1); assert.equal(current.work.reviewQuality.score, 100);
  assert.equal(current.work.published, undefined); assert.notEqual(current.work.status, 'completed');
  assert.equal(final.work?.delivery, true); resumed.complete(final, verifiedResult(final, 'published'));
  const done = await settled(h, work.id, 'completed');
  assert.equal(done.usage.runs, 6); assert.equal(done.delivery?.runId, final.eventId);
});

test('workspace acceptance: an explicit review gates the consumer and supplies the corrected source and handoff', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'claude'], true), cloud = await h.connect();
  h.server.runtime.config.safeTestAliases = ['verify-preview'];
  const plan = h.plan('Review an API before using it');
  const { work } = await call<WorkResponse>(cloud, 'handoff_work', {
    ...plan, preferences: { ...plan.preferences, allowedHarnesses: ['codex', 'claude'], maxRuns: 5 },
    tasks: [{ ...plan.tasks[0], reviewHarness: 'claude' }, { id: 'web', title: 'Web', instructions: 'Use the API', dependsOn: ['implement'] }],
  });
  const next = (index: number) => waitFor(() => peer.runs[index]);
  const first = await next(0);
  assert.deepEqual(first.work?.declaredChecks, [plan.acceptanceConditions[0]!.command]);
  peer.complete(first, { ...verifiedResult(first, 'first'), summary: 'PRE_FIX_DESCRIPTION' });
  const review = await next(1);
  assert.match(review.prompt, /PRE_FIX_DESCRIPTION/);
  assert.equal(review.work?.reviewOnly, true); assert.equal(review.harness, 'claude'); assert.equal(review.readOnly, true);
  assert.equal(review.work?.automation, undefined); assert.deepEqual(review.work?.declaredChecks, []);
  const verdict = verifiedResult(review, 'first', []);
  verdict.evidence = [{ id: 'source', kind: 'file', conditionIds: [], summary: 'Observed source', path: 'preview.html', sha256: hash('first'), passed: true }];
  verdict.review = { verdict: 'changes_requested', findings: ['Missing export column'] };
  peer.complete(review, verdict);
  const fix = await next(2);
  assert.match(fix.work!.taskId, /^integrate_/); assert.equal(fix.harness, 'codex'); assert.match(fix.prompt, /Missing export column/);
  assert.match(fix.prompt, /PRE_FIX_DESCRIPTION/);
  assert.notEqual(fix.memoryIndex, 'Stale reviewer memory');
  peer.complete(fix, { ...verifiedResult(fix, 'fixed'), summary: 'Corrected API delivered' });
  const web = await next(3);
  assert.equal(web.work?.taskId, 'web'); assert.match(web.prompt, /Corrected API delivered/);
  assert.doesNotMatch(web.prompt, /PRE_FIX_DESCRIPTION|verify-preview/);
  assert.match(web.prompt, /Missing export column/);
  assert.ok(web.prompt.includes(`"correctedBy":"${fix.work!.taskId}"`));
  assert.ok(web.prompt.includes(plan.acceptanceConditions[0]!.text));
  assert.deepEqual(web.work?.declaredChecks, [], 'an unrelated consumer never inherits another module’s automatic check');
  assert.deepEqual(web.work?.inputs.map(item => item.manifest.taskId), [fix.work!.taskId]);
  peer.complete(web, verifiedResult(web, 'page', []));
  const final = await next(4); assert.equal(final.work?.delivery, true);
  assert.match(final.prompt, /verify-preview/);
  assert.deepEqual(final.work?.inputs.map(item => item.manifest.taskId), ['web']);
  peer.complete(final, verifiedResult(final, 'all done'));
  assert.equal((await settled(h, work.id, 'completed')).usage.runs, 5);
});

test('workspace acceptance: a prior Runner cannot silently downgrade an explicitly requested read-only review', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h);
  const plan = h.plan('Requires review');
  const response = await h.request('/api/workspaces', { ...plan, tasks: [{ ...plan.tasks[0], reviewHarness: 'codex' }] });
  const { work } = await response.json() as WorkResponse;
  const first = await waitFor(() => peer.runs[0]); peer.complete(first, verifiedResult(first, 'first'));
  const stopped = await settled(h, work.id, 'stalled');
  assert.equal(peer.runs.length, 1); assert.equal(stopped.published, undefined);
  assert.match(stopped.tasks.find(task => task.kind === 'review')!.lastFailure!, /Upgrade/);
});

test('workspace acceptance: only the browser operator can accept an unbound final candidate without another run', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h), cloud = await h.connect();
  const { work } = await call<WorkResponse>(cloud, 'handoff_work', { ...h.plan('Verify manually'), acceptanceConditions: [{ id: 'preview', text: 'Visually matches the reference' }] });
  const first = await waitFor(() => peer.runs[0]); peer.complete(first, verifiedResult(first, 'first'));
  const final = await waitFor(() => peer.runs[1]); peer.complete(final, verifiedResult(final, 'candidate'));
  const pending = await settled(h, work.id, 'blocked'), decision = pending.decisions.find(item => item.acceptance)!;
  assert.equal(pending.artifacts.length, 0); assert.equal(pending.published, undefined);
  const answer = { expectedRevision: 1, requestKey: randomUUID(), answer: '确认通过' };
  await denied(cloud, 'resolve_work_decision', { ...answer, workId: work.id, decisionId: decision.id });
  const preview = await h.request(`/api/workspaces/${work.id}/artifacts/${decision.acceptance!.artifacts[0]!.id}/content`);
  assert.equal(await preview.text(), 'candidate');
  const accepted = await h.request(`/api/workspaces/${work.id}/decisions/${decision.id}/resolve`, answer);
  assert.equal((await workReceipt(accepted)).delivery?.runId, final.eventId);
  assert.equal((await settled(h, work.id, 'completed')).artifacts.length, 1);
  assert.equal((await h.request(`/api/workspaces/${work.id}/lessons`, { requestKey: randomUUID(), expectedRevision: 1,
    deliveryRunId: final.eventId, conditionId: 'preview', kind: 'project', note: 'Manual acceptance is not a bound check.' })).status, 409);
  assert.equal(peer.runs.length, 2);
});

test('workspace acceptance: fixed module engines never inherit another preferred engine model or thinking settings', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['claude', 'pi']);
  const response = await h.request('/api/workspaces', {
    ...h.plan('Mixed engine preferences'),
    tasks: [{ id: 'implement', title: 'Fixed Claude module', instructions: 'Preserve the explicit module engine', harness: 'claude', conditionIds: ['preview'] }],
    preferences: { allowedHarnesses: ['claude', 'pi'], preferredHarness: 'pi', model: 'fixture/pi-model', thinking: 'high', maxRuns: 4 },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const work = (await response.json() as WorkResponse).work;
  const module = await waitFor(() => peer.runs.find(run => run.work?.workId === work.id && run.work.taskId === 'implement'));
  assert.equal(module.harness, 'claude'); assert.equal(module.model, undefined); assert.equal(module.thinking, undefined);
  peer.complete(module, verifiedResult(module, '<p>Claude module result</p>'));
  const delivery = await waitFor(() => peer.runs.find(run => run.work?.workId === work.id && run.work.delivery));
  assert.equal(delivery.harness, 'pi'); assert.equal(delivery.model, 'fixture/pi-model'); assert.equal(delivery.thinking, 'high');
  peer.complete(delivery, verifiedResult(delivery, '<p>Verified final result</p>'));
  assert.equal((await settled(h, work.id, 'completed')).tasks.find(task => task.id === 'implement')?.harness, 'claude');
});

test('workspace acceptance: an obsolete Runner result cannot finish revised work; captured artifacts are confined', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h), cloud = await h.connect();
  const first = await call<WorkResponse>(cloud, 'handoff_work', h.plan('Revision race'));
  const oldRun = await waitFor(() => peer.runs.find(run => run.work?.workId === first.work.id && run.work.revision === 1));
  const revision = await h.request(`/api/workspaces/${first.work.id}/revisions`, {
    expectedRevision: 1, requestKey: randomUUID(), request: 'The second revision must show a different preview.',
  });
  assert.equal((await workReceipt(revision, { status: 202 })).revision, 2);
  peer.complete(oldRun, verifiedResult(oldRun, '<p>Obsolete preview</p>'));
  const currentRun = await waitFor(() => peer.runs.find(run => run.work?.workId === first.work.id && run.work.revision === 2));
  const pending = await (await h.request(`/api/workspaces/${first.work.id}`)).json() as WorkResponse;
  assert.equal(pending.work.revision, 2);
  assert.notEqual(pending.work.status, 'completed');
  assert.equal(pending.work.evidence.some(item => item.revision === 2), false, 'Old evidence cannot satisfy the new revision');
  const html = '<!doctype html><p>Current preview</p><script>window.fixture = true;</script>';
  peer.complete(currentRun, verifiedResult(currentRun, html));
  const delivery = await waitFor(() => peer.runs.find(run => run.work?.workId === first.work.id && run.work.revision === 2 && run.work.delivery));
  const intermediate = await (await h.request(`/api/workspaces/${first.work.id}`)).json() as WorkResponse;
  assert.notEqual(intermediate.work.status, 'completed', 'A module result does not prove combined delivery');
  assert.equal(intermediate.work.artifacts.length, 0, 'Only published delivery artifacts belong on the main work surface');
  assert.ok(delivery.work!.inputs.length > 0);
  peer.complete(delivery, verifiedResult(delivery, html));
  const finished = await settled(h, first.work.id, 'completed');
  const artifact = finished.artifacts.find(item => item.revision === 2)!;
  assert.ok(artifact);
  assert.equal(finished.deliveredAt, undefined, 'Completion does not claim cloud delivery');
  const content = await h.request(`/api/workspaces/${finished.id}/artifacts/${artifact.id}/content`);
  assert.equal(content.status, 200);
  assert.match(content.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(content.headers.get('content-disposition') ?? '', /filename="artifact-[^"]+\.html"; filename\*=UTF-8''preview\.html/);
  assert.equal(await content.text(), html);
  const csp = content.headers.get('content-security-policy') ?? '';
  assert.match(csp, /sandbox/);
  assert.equal(csp.includes('allow-same-origin'), false);
  assert.match(csp, /connect-src 'none'|default-src 'none'/);
  assert.notEqual(content.headers.get('x-frame-options'), 'DENY', 'Authorized preview must actually be frameable');
  const sibling = await h.create('Other artifact owner');
  assert.equal((await h.request(`/api/workspaces/${sibling.id}/artifacts/${artifact.id}/content`)).status, 404);
  const fromCloud = await call<WorkResponse>(cloud, 'inspect_work', { workId: finished.id, acknowledgeRevision: 2 });
  assert.ok(fromCloud.work.deliveredAt);
});

test('workspace acceptance: one missing decision leaves independent modules runnable and its answer resumes the work', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h), input = h.plan('Partial blockage');
  const response = await h.request('/api/workspaces', {
    ...input,
    acceptanceConditions: [
      { id: 'preview', text: 'The chosen classification is verified.', command: { executable: 'verify-preview', args: [] } },
      { id: 'other', text: 'Independent original-file preservation check passes.', command: { executable: 'verify-preview', args: [] } },
    ],
    tasks: [
      { id: 'choose', title: 'Classify photos', instructions: 'Use the saved classification decision.', conditionIds: ['preview'] },
      { id: 'independent', title: 'Check original files', instructions: 'Verify originals are preserved.', conditionIds: ['other'] },
    ],
  });
  assert.equal(response.status, 201, await response.clone().text());
  const initial = await response.json() as WorkResponse;
  const blockedRun = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'choose'));
  assert.ok(blockedRun.work);
  peer.complete(blockedRun, { workId: blockedRun.work.workId, revision: blockedRun.work.revision, taskId: blockedRun.work.taskId, status: 'blocked', summary: 'Classification choice is missing.', artifacts: [], evidence: [],
    questions: [{ key: 'color', question: 'Should color-adjusted copies count as similar?', options: ['Include', 'Exclude'], taskIds: ['choose'] }] });
  const independent = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'independent'));
  peer.complete(independent, verifiedResult(independent, '<p>Original-file check completed</p>', ['other']));
  const blocked = await settled(h, initial.work.id, 'blocked');
  assert.equal(blocked.tasks.find(task => task.id === 'independent')?.status, 'verified');
  assert.equal(blocked.tasks.find(task => task.id === 'choose')?.status, 'blocked');
  const question = blocked.decisions.find(item => !item.answer)!;
  const answer = { expectedRevision: 1, requestKey: randomUUID(), answer: 'Include color-adjusted copies.' };
  const answered = await h.request(`/api/workspaces/${blocked.id}/decisions/${question.id}/resolve`, answer);
  await workReceipt(answered);
  const resume = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'choose' && run.eventId !== blockedRun.eventId));
  assert.match(resume.prompt, /Include color-adjusted copies/);
  const replay = await h.request(`/api/workspaces/${blocked.id}/decisions/${question.id}/resolve`, answer);
  await workReceipt(replay, { inserted: false });
  peer.complete(resume, verifiedResult(resume, '<p>Classification complete</p>'));
  const delivery = await waitFor(() => peer.runs.find(run => run.work?.workId === blocked.id && run.work.delivery));
  assert.equal(delivery.work!.inputs.length, 2, 'Final delivery receives both verified module sources');
  peer.complete(delivery, verifiedResult(delivery, '<p>Combined verified preview</p>', ['preview', 'other']));
  const final = await settled(h, blocked.id, 'completed');
  assert.equal(final.tasks.filter(task => task.status === 'verified').length, 3);
  assert.equal(peer.runs.filter(run => run.work?.workId === blocked.id).length, 4, 'Answer replay must not schedule a duplicate run');
});

test('workspace acceptance: concurrent reservations respect the shared work budget and never start a third over-budget module', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h);
  const ids = ['first', 'second', 'third'];
  const response = await h.request('/api/workspaces', {
    ...h.plan('Concurrent admission budget'),
    acceptanceConditions: ids.map(id => ({ id, text: `Check ${id}` })),
    tasks: ids.map(id => ({ id, title: id, instructions: `Verify ${id}`, conditionIds: [id] })),
    preferences: { allowedHarnesses: ['codex'], preferredHarness: 'codex', maxRuns: 2, maxConcurrentTasks: 2, maxWallTimeMs: 10_000 },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const { work } = await response.json() as WorkResponse;
  await waitFor(() => peer.runs.filter(run => run.work?.workId === work.id).length === 2);
  const active = h.server.runtime.store.listEvents(work.scopeKey).filter(event => event.status === 'running');
  assert.equal(active.length, 2, 'Both independent modules must be admitted before either has finished');
  assert.equal(new Set(active.map(event => event.sessionId)).size, 2);
  const snapshot = await (await h.request(`/api/workspaces/${work.id}`)).json() as { work: PublicWork; runs: WorkRun[] };
  assert.equal(snapshot.work.usage.runs, 2);
  const reserved = snapshot.runs.reduce((sum, run) => sum + (run.reservedWallTimeMs ?? 0), 0);
  assert.ok(reserved > 0 && reserved + snapshot.work.usage.wallTimeMs <= 10_000, 'Concurrent reservations cannot each spend the full allowance');
  for (const run of [...peer.runs]) peer.complete(run, verifiedResult(run, `<p>${run.work!.taskId}</p>`, [run.work!.taskId]));
  const stopped = await settled(h, work.id, 'budget_exhausted');
  assert.equal(stopped.usage.runs, 2);
  assert.equal(peer.runs.filter(run => run.work?.workId === work.id).length, 2);
  assert.equal(stopped.artifacts.length, 0, 'Without final delivery, intermediate files are not the published result');
});

for (const capable of [true, false]) test(`failover requires negotiated capability and cannot contradict an acknowledged checkout (${capable})`, async t => {
  const h = await harness(t), peer = await protocolPeer(t, h, ['codex', 'pi'], false, false, false, capable);
  const client = await h.connect(), plan = h.plan('Do not retry an acknowledged writer');
  const { work } = await call<WorkResponse>(client, 'handoff_work', {
    ...plan, preferences: { allowedHarnesses: ['codex', 'pi'], routing: 'adaptive', failover: true, maxRuns: 4 },
  });
  const first = await waitFor(() => peer.runs[0]);
  assert.equal(first.work?.allowFailover, capable ? true : undefined);
  assert.equal(h.server.runtime.state().scopeEngines.find(item => item.scopeKey === work.scopeKey)?.failoverAvailable, capable);
  await waitFor(() => h.server.runtime.workspaces.store.require(work.id).base);
  peer.send({ type: 'run.finished', eventId: first.eventId, sessionId: first.sessionId, outcome: 'failed', finalText: '',
    workMetrics: { kind: 'runner' }, workFailure: 'engine_unavailable', workRetrySafety: 'not_started' });
  const stopped = await settled(h, work.id, 'stalled');
  assert.equal(stopped.tasks[0]?.diagnosis?.requiresInspection, true);
  assert.equal(stopped.tasks[0]?.failover, undefined); assert.equal(peer.runs.length, 1);
  assert.equal(stopped.usage.runs, 1); assert.equal(h.server.runtime.store.pendingScopes().length, 0);
});

test('MCP inspects sanitized failure categories, checks the selected attempts, and never silently replays a failed call', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h), client = await h.connect(), work = await h.create('Recover network fault');
  const run = await waitFor(() => peer.runs[0]);
  const privateText = 'untrusted-provider-body-not-for-the-next-agent';
  peer.send({ type: 'run.finished', eventId: run.eventId, sessionId: run.sessionId, outcome: 'failed', workFailure: 'network',
    finalText: privateText, error: privateText, diffStat: privateText });
  const stopped = await settled(h, work.id, 'stalled');
  assert.equal(stopped.tasks[0]?.diagnosis?.code, 'network');
  const detail = await call<WorkResponse & { runs: WorkRun[] }>(client, 'inspect_work', { workId: work.id, runId: run.eventId });
  assert.equal(detail.runs[0]?.diagnosis?.requiresInspection, true);
  assert.ok(!JSON.stringify(detail).includes(privateText));
  assert.ok(!JSON.stringify(h.server.runtime.store.getEvent(run.eventId)).includes(privateText));
  assert.ok(!JSON.stringify(h.server.runtime.store.getSession(run.sessionId)).includes(privateText));
  const input = { workId: work.id, requestKey: randomUUID(), expectedRevision: 1, taskIds: ['implement'], evidence: 'Checked the file; only verify what is left.' };
  await denied(client, 'resume_work', input);
  await denied(client, 'resume_work', { ...input, inspected: true, expectedAttempts: { implement: 2 } });
  assert.equal(peer.runs.length, 1);
  const confirmed = { ...input, inspected: true, expectedAttempts: { implement: 1 } };
  assert.equal((await call<WorkResponse>(client, 'resume_work', confirmed)).inserted, true);
  assert.equal((await call<WorkResponse>(client, 'resume_work', confirmed)).inserted, false);
  const next = await waitFor(() => peer.runs[1]);
  assert.equal(next.sessionId, run.sessionId); assert.notEqual(next.work?.executionId, run.work?.executionId);
  assert.equal(next.oneShotApprovedDigest, undefined);
  assert.ok(!next.prompt.includes(privateText)); assert.match(next.prompt, /Checked the file/);
  peer.complete(next, verifiedResult(next, 'fixed'));
  const delivery = await waitFor(() => peer.runs[2]);
  peer.complete(delivery, verifiedResult(delivery, 'verified'));
  assert.equal((await settled(h, work.id, 'completed')).usage.runs, 3);
});

test('workspace acceptance: a failed outer Runner receipt cannot publish an apparently successful inner report', async t => {
  const h = await harness(t), peer = await protocolPeer(t, h), work = await h.create('Failed envelope');
  const run = await waitFor(() => peer.runs.find(frame => frame.work?.workId === work.id));
  peer.complete(run, verifiedResult(run, '<p>This should not be published</p>'), 'failed');
  const stopped = await settled(h, work.id, 'stalled');
  assert.equal(stopped.artifacts.length, 0);
  assert.equal(stopped.evidence.filter(item => item.passed).length, 0);
  assert.equal(stopped.deliveredAt, undefined);
  assert.equal(peer.runs.filter(frame => frame.work?.workId === work.id).length, 1, 'Failed receipt cannot schedule final delivery');
});
