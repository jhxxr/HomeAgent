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
import { LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, type RunExecute } from '../src/shared/protocol-v2.js';
import type { WorkspaceGitReceipt } from '../src/shared/workspace-git.js';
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
    acceptanceConditions: [{ id: 'preview', text: 'The preview is available and original files are unchanged.' }],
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
async function protocolPeer(t: TestContext, h: Awaited<ReturnType<typeof harness>>, harnesses: Array<'claude' | 'codex' | 'pi'> = ['codex']) {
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
    version: 'fixture', instanceId: randomUUID(), projects: [], capabilities: [LOCAL_HARNESS_CAPABILITY, LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY] });
  await waitFor(() => all.some(frame => frame.type === 'welcome'));
  await waitFor(() => h.server.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  send({ type: 'runner.hello', runnerId: deviceId, platform: process.platform,
    harnesses: harnesses.map(kind => ({ kind, executablePath: process.execPath, version: 'acceptance-fixture' })), workspaces: { workspace: h.root } });
  await waitFor(() => harnesses.every(kind => h.server.hub.localHarnessInfo(deviceId)?.harnesses.includes(kind)));
  const complete = (frame: RunExecute, result: WorkResult, outcome: 'completed' | 'failed' | 'cancelled' = 'completed') => send({
    type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId,
    outcome, finalText: 'Structured acceptance fixture receipt', workResult: result,
    ...(result.status === 'completed' ? { workOutput: protocolOutput(frame, protocolBase(frame, bases)) } : {}),
  });
  return { runs, send, complete };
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
    const treeOid = hash(`base-tree:${frame.work.baseCommit ?? frame.work.workId}`).slice(0, 40);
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
    const treeOid = hash(JSON.stringify(sources)).slice(0, 40);
    input = protocolSnapshot(`refs/homeagent/workspaces/${workId}/r${revision}/compositions/${hash(JSON.stringify(sources))}`, {
      version: 1, kind: 'composition', workId, revision, treeOid, base: protocolSource(base), sources,
    });
  }
  return protocolSnapshot(`refs/homeagent/workspaces/${workId}/r${revision}/tasks/${taskId}/executions/${executionId}`, {
    version: 1, kind: 'task', workId, revision, taskId, executionId,
    treeOid: hash(`${executionId}:${taskId}`).slice(0, 40), base: protocolSource(base), input: protocolSource(input),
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
      sha256: hash(output), command: { executable: process.execPath, args: ['--version'], exitCode: 0, output } }],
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
  assert.ok(revision.ok, await revision.clone().text());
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
      { id: 'preview', text: 'The chosen classification is verified.' },
      { id: 'other', text: 'Independent original-file preservation check passes.' },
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
  assert.ok(answered.ok, await answered.clone().text());
  const resume = await waitFor(() => peer.runs.find(run => run.work?.taskId === 'choose' && run.eventId !== blockedRun.eventId));
  assert.match(resume.prompt, /Include color-adjusted copies/);
  const replay = await h.request(`/api/workspaces/${blocked.id}/decisions/${question.id}/resolve`, answer);
  assert.ok(replay.ok, await replay.clone().text());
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
