import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHomeServer } from '../src/server/app.js';
import { delegationToolSchemas, delegationToolVisible } from '../src/shared/delegation.js';
import { hash, type ClientToken } from '../src/server/store.js';
import { ApprovalGate } from '../src/server/runtime/approval-gate.js';
import { fixture, freePort, setDeviceProjects } from './helpers.js';

const textResult = (response: any) => JSON.parse(response.content[0]!.text);
const publicToolNames = ['delegate_run', 'handoff_work', 'inspect_runs', 'inspect_work', 'list_runners', 'resolve_approval', 'resolve_work_decision', 'resume_work', 'revise_work', 'steer_or_reply'];
const readToolNames = ['inspect_runs', 'inspect_work', 'list_runners'];

test('public MCP exposes scoped delegation and workspace tools with strict inputs and truthful queue IDs', async t => {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const server = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db: path.join(f.directory, 'server.sqlite'),
    password: 'delegation-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1 });
  const deviceId = randomUUID(), runnerToken = 'runner-token';
  server.store.put('devices', deviceId, { id: deviceId, name: 'delegation-runner', tokenHash: hash(runnerToken), revoked: false, paused: false,
    projects: [], platform: process.platform, lastSeen: 0, created: Date.now() });
  setDeviceProjects(server.store, deviceId, f.config);
  const scopeKey = `${deviceId}:workspace`, now = Date.now();
  server.runtime.store.upsertScope({ scopeKey, deviceId, projectId: 'workspace', enabled: true, allowWrites: true, allowExecution: true,
    allowGit: true, worktreeOnly: false, createdAt: now, updatedAt: now, rootHash: hash(f.root), permissionRevision: 0 });

  const eventId = randomUUID(), sessionId = server.runtime.store.createSession(scopeKey).id;
  const runId = server.runtime.store.enqueueEvent({ scopeKey, source: 'test', dedupeKey: randomUUID(), sessionId, payload: { text: 'Initial run' } }).event.id;
  const seen: Array<{ name: string; principal: ClientToken; args: unknown }> = [];
  const runtime = server.runtime as any;
  runtime.delegateRun = (principal: ClientToken, args: unknown) => {
    seen.push({ name: 'delegate_run', principal, args });
    return { runId, eventId, sessionId: null, status: 'queued' as const, inserted: true };
  };
  runtime.steerOrReply = (principal: ClientToken, args: unknown) => {
    seen.push({ name: 'steer_or_reply', principal, args });
    return { runId, eventId, sessionId, status: 'queued' as const, inserted: true };
  };
  runtime.resolveApproval = (principal: ClientToken, args: { approval_id: string; decision: 'approve' | 'reject'; note?: string }) => {
    seen.push({ name: 'resolve_approval', principal, args }); return { approval_id: args.approval_id, decision: 'approved' };
  };
  runtime.inspectRuns = (principal: ClientToken, args: unknown) => {
    seen.push({ name: 'inspect_runs', principal, args });
    return { events: [{ id: eventId }], sessions: [{ id: sessionId }], approvals: [] };
  };
  runtime.listRunners = (principal: ClientToken) => { seen.push({ name: 'list_runners', principal, args: {} }); return [{ id: deviceId, projects: [{ id: 'workspace' }] }]; };
  await server.listen();

  const clients: Client[] = [];
  const connect = async (tools?: string[], scopes: Array<'read' | 'write'> = ['read', 'write']) => {
    const raw = server.store.mintToken({ id: `delegation:${randomUUID()}`, kind: 'pat', clientId: 'delegation-test', family: randomUUID(),
      scopes, devices: [deviceId], projects: ['workspace'], projectGrants: { [deviceId]: ['workspace'] }, ...(tools ? { tools } : {}), expires: Date.now() + 60000 });
    const client = new Client({ name: 'delegation-test', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${raw}` } } }));
    return client;
  };
  t.after(async () => { for (const client of clients) await client.close(); await server.close(); await f.cleanup(); });

  const client = await connect(), names = (await client.listTools()).tools.map(tool => tool.name).sort();
  assert.deepEqual(names, publicToolNames);
  const accepted = textResult(await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeKey, prompt: 'Inspect this project', harness: 'codex', dedupe_key: 'request-1234' } }));
  assert.deepEqual(accepted, { run_id: runId, event_id: eventId, session_id: null, status: 'queued', inserted: true });
  assert.deepEqual(seen[0]!.args, { scope_key: scopeKey, prompt: 'Inspect this project', harness: 'codex', dedupe_key: 'request-1234' });

  const steered = textResult(await client.callTool({ name: 'steer_or_reply', arguments: { run_id: runId, message: 'Continue with Claude', harness: 'claude' } }));
  assert.deepEqual(steered, { run_id: runId, event_id: eventId, session_id: sessionId, status: 'queued', inserted: true });
  const approvalId = server.runtime.store.createDeferred({ scopeKey, sessionId, toolUseId: randomUUID(), toolName: 'test_gate',
    toolArgs: { command: 'git status' }, riskReason: 'Review command', preview: {}, expiresAt: Date.now() + 60000 }).id;
  assert.deepEqual(textResult(await client.callTool({ name: 'resolve_approval', arguments: { approval_id: approvalId, decision: 'approve', note: 'Reviewed' } })),
    { approval_id: approvalId, decision: 'approved' });
  assert.deepEqual(textResult(await client.callTool({ name: 'inspect_runs', arguments: { scope_key: scopeKey, limit: 5 } })),
    { events: [{ id: eventId }], sessions: [{ id: sessionId }], approvals: [] });
  assert.deepEqual(textResult(await client.callTool({ name: 'list_runners', arguments: {} })), [{ id: deviceId, projects: [{ id: 'workspace' }] }]);
  assert.equal((await client.callTool({ name: 'delegate_run', arguments: { scopeKey, prompt: 'invalid camel case' } })).isError, true);
  assert.equal((await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeKey, prompt: 'strict', unexpected: true } })).isError, true);
  assert.equal((await client.callTool({ name: 'inspect_runs', arguments: { run_id: runId, scope_key: scopeKey, another: 1 } })).isError, true);
  assert.equal((await client.callTool({ name: 'write_file', arguments: { projectId: 'workspace', path: 'x', content: 'x' } })).isError, true);
  assert.equal((await client.callTool({ name: 'submit_event', arguments: { scopeKey, text: 'legacy tool is not public' } })).isError, true);

  const readOnly = await connect(undefined, ['read']);
  assert.deepEqual((await readOnly.listTools()).tools.map(tool => tool.name).sort(), readToolNames);
  assert.equal((await readOnly.callTool({ name: 'delegate_run', arguments: { scope_key: scopeKey, prompt: 'denied' } })).isError, true);

  const narrowlyScoped = await connect(['submit_event', 'inspect_runs', 'delegate_run']);
  assert.deepEqual((await narrowlyScoped.listTools()).tools.map(tool => tool.name).sort(), ['delegate_run', 'inspect_runs']);
  assert.equal((await narrowlyScoped.callTool({ name: 'list_runners', arguments: {} })).isError, true);
  assert.equal((await narrowlyScoped.callTool({ name: 'steer_or_reply', arguments: { run_id: runId, message: 'must not be allowed' } })).isError, true);

  const token = server.store.all<ClientToken>('tokens').find(item => item.id.startsWith('delegation:'))!;
  assert.equal(delegationToolVisible({ ...token, assist: { sessionId: randomUUID(), localConsentRevision: 1 } }, 'delegate_run'), false);
  assert.equal(delegationToolVisible({ ...token, assist: { sessionId: randomUUID(), localConsentRevision: 1 } }, 'inspect_runs'), false);
  assert.equal(delegationToolSchemas.delegate_run.safeParse({ scope_key: `proj:${deviceId}:workspace`, prompt: 'legacy prefix' }).success, true);
  assert.equal(delegationToolSchemas.delegate_run.safeParse({ scope_key: `dev:${deviceId}:workspace`, prompt: 'legacy prefix' }).success, true);
  for (const invalid of [{ status: 'running' }, { runId: 'unusable-id' }, { sessionId: '' }, { inserted: 'true' }]) {
    runtime.delegateRun = () => ({ runId, eventId, sessionId: null, status: 'queued', ...invalid });
    const rejected = textResult(await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeKey, prompt: 'Check receipt contract' } }));
    assert.equal(rejected.error, 'runtime_contract'); assert.equal(rejected.outcomeUnknown, true);
  }
  runtime.delegateRun = undefined;
  const unavailable = textResult(await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeKey, prompt: 'Missing facade method' } }));
  assert.equal(unavailable.error, 'runtime_unavailable'); assert.equal(unavailable.outcomeUnknown, false);
});

async function delegationHarness(t: TestContext) {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const server = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db: path.join(f.directory, 'server.sqlite'),
    password: 'delegation-regression-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1 });
  const clients: Client[] = [], a = randomUUID(), b = randomUUID(), scopes = [a, b].map(id => `${id}:workspace`);
  t.after(async () => { for (const client of clients) await client.close(); await server.close(); await f.cleanup(); });
  for (const [index, deviceId] of [a, b].entries()) {
    server.store.put('devices', deviceId, { id: deviceId, name: `Runner ${index}`, tokenHash: hash(randomUUID()), revoked: false, paused: false,
      projects: structuredClone(f.config.projects), platform: process.platform, lastSeen: 0, created: Date.now() });
    setDeviceProjects(server.store, deviceId, f.config);
    const now = Date.now();
    server.runtime.store.upsertScope({ scopeKey: scopes[index]!, deviceId, projectId: 'workspace', enabled: true, allowWrites: true, allowExecution: true,
      allowGit: true, worktreeOnly: false, createdAt: now, updatedAt: now, rootHash: hash(f.root), permissionRevision: 0 });
  }
  await server.listen();
  const connect = async (changes: Partial<ClientToken> = {}) => {
    const raw = server.store.mintToken({ id: `delegation:${randomUUID()}`, kind: 'pat', clientId: 'delegation-regression', family: randomUUID(),
      scopes: ['read', 'write'], devices: [a], projects: ['workspace'], projectGrants: { [a]: ['workspace'] }, expires: Date.now() + 60000, ...changes });
    const client = new Client({ name: 'delegation-regression', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${raw}` } } }));
    return { client, tokenHash: hash(raw) };
  };
  return { server, a, b, scopeA: scopes[0]!, scopeB: scopes[1]!, root: f.root, connect };
}

test('delegation arguments reject empty dedupe IDs, invalid enums and extra fields on all five tools', () => {
  const runId = randomUUID(), valid = {
    delegate_run: { scope_key: 'runner:project', prompt: 'Inspect' },
    steer_or_reply: { run_id: runId, message: 'Continue' },
    resolve_approval: { approval_id: runId, decision: 'approve' },
    inspect_runs: { run_id: runId, limit: 100 }, list_runners: {},
  };
  for (const name of Object.keys(delegationToolSchemas) as Array<keyof typeof delegationToolSchemas>) {
    assert.equal(delegationToolSchemas[name].safeParse(valid[name]).success, true, name);
    for (const input of [null, [], 'arguments', { ...valid[name], unexpected: true }]) assert.equal(delegationToolSchemas[name].safeParse(input).success, false, name);
  }
  for (const args of [{ prompt: ' ' }, { prompt: 'x\0y' }, { scope_key: `${'a'.repeat(65)}:p` }, { scope_key: `runner:${'x'.repeat(120)}` }, { harness: 'unsupported' }, { isolated_worktree: 'true' }, { dedupe_key: '   ' }, { dedupe_key: 'x\0y' }]) {
    assert.equal(delegationToolSchemas.delegate_run.safeParse({ ...valid.delegate_run, ...args }).success, false);
  }
  for (const args of [{ run_id: 'not-a-uuid' }, { message: '\0' }, { dedupe_key: ' ' }]) assert.equal(delegationToolSchemas.steer_or_reply.safeParse({ ...valid.steer_or_reply, ...args }).success, false);
  for (const decision of ['approved', 'allow', true, null]) assert.equal(delegationToolSchemas.resolve_approval.safeParse({ ...valid.resolve_approval, decision }).success, false);
  assert.equal(delegationToolSchemas.resolve_approval.safeParse({ ...valid.resolve_approval, note: 'x\0y' }).success, false);
  for (const limit of [0, 101, 1.5, '20', Infinity]) assert.equal(delegationToolSchemas.inspect_runs.safeParse({ limit }).success, false);
});

test('MCP queues without an online Runner, reuses delivery IDs and resumes one conversation across engine choices', async t => {
  const { server, scopeA, connect } = await delegationHarness(t), { client } = await connect();
  const args = { scope_key: scopeA, prompt: 'Inspect offline project', harness: 'codex', isolated_worktree: true, dedupe_key: 'one-delivery' };
  const first = await client.callTool({ name: 'delegate_run', arguments: args }); assert.equal(first.isError, undefined);
  const receipt = textResult(first), pending = server.runtime.store.getEvent(receipt.event_id)!;
  assert.equal(receipt.status, 'queued'); assert.equal(receipt.run_id, pending.id); assert.equal(pending.status, 'pending');
  assert.equal(pending.sessionId, null); assert.deepEqual(pending.payload, { text: args.prompt, harness: 'codex', isolatedWorktree: true });
  const repeated = textResult(await client.callTool({ name: 'delegate_run', arguments: args }));
  assert.equal(repeated.event_id, receipt.event_id); assert.equal(repeated.inserted, false);
  const conflict = await client.callTool({ name: 'delegate_run', arguments: { ...args, prompt: 'Different instruction' } });
  assert.equal(conflict.isError, true); assert.equal(textResult(conflict).error, 'dedupe_conflict');
  assert.equal(server.runtime.store.listEvents(scopeA).length, 1);

  const follow = textResult(await client.callTool({ name: 'steer_or_reply', arguments: { run_id: receipt.run_id, message: 'Have Claude review this', harness: 'claude', dedupe_key: 'reply-one' } }));
  const reply = server.runtime.store.getEvent(follow.event_id)!;
  assert.equal(follow.status, 'queued'); assert.ok(follow.session_id); assert.equal(reply.sessionId, follow.session_id);
  assert.equal(reply.payload.harness, 'claude'); assert.equal(server.runtime.store.getEvent(receipt.event_id)!.sessionId, follow.session_id);
  const continued = textResult(await client.callTool({ name: 'steer_or_reply', arguments: { run_id: follow.session_id, message: 'Continue with Codex', harness: 'codex' } }));
  assert.equal(continued.session_id, follow.session_id); assert.equal(server.runtime.store.getEvent(continued.event_id)!.payload.harness, 'codex');
  const audit = server.store.audits().filter(item => item.tool === 'steer_or_reply');
  assert.equal(audit.length, 2); assert.ok(audit.every(item => item.projectId === 'workspace' && item.deviceId === server.runtime.store.getScope(scopeA)!.deviceId));
});

test('run and approval IDs cannot bypass project grants or a supplied scope filter', async t => {
  const { server, a, b, scopeA, scopeB, connect } = await delegationHarness(t);
  const sessionB = server.runtime.store.createSession(scopeB);
  const eventB = server.runtime.store.enqueueEvent({ scopeKey: scopeB, source: 'test', dedupeKey: 'private-event', sessionId: sessionB.id, payload: { text: 'Private' } }).event;
  const approvalB = server.runtime.store.createDeferred({ scopeKey: scopeB, sessionId: sessionB.id, toolUseId: 'private-call', toolName: 'Bash',
    toolArgs: { command: 'git push' }, riskReason: 'Publish private code', preview: {}, expiresAt: Date.now() + 60000 });
  const { client } = await connect();
  for (const [name, args] of [
    ['delegate_run', { scope_key: scopeB, prompt: 'Denied' }], ['steer_or_reply', { run_id: eventB.id, message: 'Denied' }],
    ['inspect_runs', { run_id: sessionB.id }], ['resolve_approval', { approval_id: approvalB.id, decision: 'approve' }],
  ] as const) {
    const response = await client.callTool({ name, arguments: args }); assert.equal(response.isError, true, name); assert.equal(textResult(response).error, 'scope_forbidden', name);
  }
  assert.equal(server.runtime.store.getDeferred(approvalB.id)!.decision, null);
  const broad = (await connect({ devices: [a, b], projectGrants: { [a]: ['workspace'], [b]: ['workspace'] } })).client;
  const mismatched = await broad.callTool({ name: 'inspect_runs', arguments: { scope_key: scopeA, run_id: eventB.id } });
  assert.equal(mismatched.isError, true); assert.equal(textResult(mismatched).error, 'run_scope_mismatch');
  const matched = await broad.callTool({ name: 'inspect_runs', arguments: { scope_key: scopeB, run_id: eventB.id } });
  assert.notEqual(matched.isError, true); assert.equal(textResult(matched).events[0].id, eventB.id);
  const global = textResult(await client.callTool({ name: 'inspect_runs', arguments: {} }));
  assert.equal(global.events.length, 0); assert.equal(global.sessions.length, 0); assert.equal(global.approvals.length, 0);
  const visible = textResult(await client.callTool({ name: 'list_runners', arguments: {} }));
  assert.deepEqual(visible.map((runner: any) => runner.id), [a]);
  const noDeviceConstraint = (await connect({ devices: null })).client;
  assert.deepEqual(textResult(await noDeviceConstraint.callTool({ name: 'list_runners', arguments: {} })).map((runner: any) => runner.id), [a], 'a Runner without an authorized project must be omitted');
});

test('MCP approval decisions respect TTL and produce one cold resume event with the decision note', async t => {
  const { server, scopeA, root, connect } = await delegationHarness(t), { client } = await connect();
  const session = server.runtime.store.createSession(scopeA);
  let clock = Date.now(); t.mock.method(Date, 'now', () => clock);
  const expired = server.runtime.store.createDeferred({ scopeKey: scopeA, sessionId: session.id, toolUseId: 'expired', toolName: 'Bash',
    toolArgs: { command: 'git push' }, riskReason: 'Publish', preview: {}, expiresAt: clock + 1000 });
  clock += 1000;
  const denied = await client.callTool({ name: 'resolve_approval', arguments: { approval_id: expired.id, decision: 'approve' } });
  assert.equal(denied.isError, true); assert.equal(textResult(denied).error, 'approval_expired');
  assert.equal(server.runtime.store.listEvents(scopeA).length, 0);
  const origin = server.runtime.store.enqueueEvent({ scopeKey: scopeA, source: 'test', sessionId: session.id, dedupeKey: 'approval-origin', payload: { text: 'Publish changes' } }).event;
  const gate = new ApprovalGate(server.runtime.store, { hotWaitMs: 0 }); t.after(() => gate.close());
  const waiting = await gate.ask({ eventId: origin.id, sessionId: session.id, scopeKey: scopeA, harness: 'codex', toolName: 'Bash',
    toolArgs: { command: 'git push' }, worktreePath: root, riskReason: 'Publish' });
  assert.equal(waiting.decision, 'defer');
  const approval = server.runtime.store.getDeferred(waiting.approvalId!)!;
  const accepted = await client.callTool({ name: 'resolve_approval', arguments: { approval_id: approval.id, decision: 'approve', note: 'Reviewed exact command' } });
  assert.notEqual(accepted.isError, true);
  const call = server.runtime.store.getDeferred(approval.id)!;
  assert.equal(call.decision, 'approved'); assert.equal(call.decisionNote, 'Reviewed exact command');
  const resumed = server.runtime.store.listEvents(scopeA).filter(event => event.source === 'approval');
  assert.equal(resumed.length, 1); assert.equal(resumed[0]!.source, 'approval'); assert.equal(resumed[0]!.sessionId, session.id);
  const again = await client.callTool({ name: 'resolve_approval', arguments: { approval_id: approval.id, decision: 'reject' } });
  assert.equal(again.isError, true); assert.equal(textResult(again).error, 'approval_consumed'); assert.equal(server.runtime.store.listEvents(scopeA).filter(event => event.source === 'approval').length, 1);
});

test('effective tool discovery follows PAT and OAuth scope changes, empty grants and credential revocation', async t => {
  const { server, a, b, scopeA, connect } = await delegationHarness(t);
  for (const changes of [{ devices: [] }, { projects: [] }, { projectGrants: {} }, { projects: ['other'], projectGrants: { [a]: ['workspace'], [b]: ['other'] } }]) {
    const { client } = await connect(changes);
    assert.deepEqual((await client.listTools()).tools, []);
    const denied = await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeA, prompt: 'Denied empty grant' } });
    assert.equal(denied.isError, true); assert.equal(textResult(denied).error, 'tool_forbidden');
  }
  const registration = server.oauth.clientsStore.registerClient({ client_name: 'Delegation regression', redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' });
  const oauth = (await connect({ kind: 'access', clientId: registration.client_id, scopeLimit: ['read'] })).client;
  assert.deepEqual((await oauth.listTools()).tools.map(tool => tool.name).sort(), readToolNames);
  const { client, tokenHash } = await connect();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), publicToolNames);
  const token = server.store.get<ClientToken>('tokens', tokenHash)!;
  server.store.put('tokens', tokenHash, { ...token, scopes: ['read'], tools: ['inspect_runs'] });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['inspect_runs']);
  const denied = await client.callTool({ name: 'delegate_run', arguments: { scope_key: scopeA, prompt: 'No longer permitted' } });
  assert.equal(denied.isError, true); assert.equal(textResult(denied).error, 'tool_forbidden'); assert.equal(textResult(denied).outcomeUnknown, false);
  const invalid = await client.callTool({ name: 'inspect_runs', arguments: { limit: '20' } });
  assert.equal(textResult(invalid).error, 'invalid_input'); assert.match(textResult(invalid).message, /limit/);
  server.store.put('tokens', tokenHash, { ...token, revoked: true });
  await assert.rejects(client.listTools());
  for (const field of ['authorizationExpiresAt', 'credentialExpiresAt'] as const) assert.equal(delegationToolVisible({ ...token, [field]: Date.now() - 1 }, 'inspect_runs'), false);
});

test('all five MCP tools recheck project revocation after transport authentication and before dispatch', async t => {
  const { server, a, scopeA, connect } = await delegationHarness(t), { client, tokenHash } = await connect();
  const token = server.store.get<ClientToken>('tokens', tokenHash)!;
  const session = server.runtime.store.createSession(scopeA);
  const event = server.runtime.store.enqueueEvent({ scopeKey: scopeA, source: 'test', dedupeKey: 'revocation-origin', sessionId: session.id, payload: { text: 'Original instruction' } }).event;
  const approval = server.runtime.store.createDeferred({ scopeKey: scopeA, sessionId: session.id, toolUseId: 'revocation-approval', toolName: 'Bash',
    toolArgs: { command: 'git push' }, riskReason: 'Publish', preview: {}, expiresAt: Date.now() + 60000 });
  const originalVerify = server.oauth.verifyAccessToken.bind(server.oauth);
  let afterAuthentication: (() => void) | undefined;
  t.mock.method(server.oauth, 'verifyAccessToken', async raw => {
    const auth = await originalVerify(raw), change = afterAuthentication;
    afterAuthentication = undefined; change?.(); return auth;
  });
  const revokeProjects = () => server.store.put('authorizations', token.family, { revision: 1, permanent: {
    bindingMode: 'bound_projects', scopes: ['read', 'write'], devices: [a], projectGrants: {}, tools: null,
    machineAccess: false, unrestrictedExecution: false,
  } });
  for (const [name, args] of [
    ['delegate_run', { scope_key: scopeA, prompt: 'Must not enqueue' }],
    ['steer_or_reply', { run_id: event.id, message: 'Must not continue', harness: 'claude' }],
    ['resolve_approval', { approval_id: approval.id, decision: 'approve' }],
    ['inspect_runs', { run_id: event.id }], ['list_runners', {}],
  ] as const) {
    server.store.delete('authorizations', token.family); afterAuthentication = revokeProjects;
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, true, name);
    assert.equal(textResult(response).error, 'tool_forbidden', name);
    assert.equal(textResult(response).outcomeUnknown, false, name);
  }
  assert.equal(server.runtime.store.listEvents(scopeA).length, 1);
  assert.equal(server.runtime.store.getDeferred(approval.id)!.decision, null);
  server.store.delete('authorizations', token.family); afterAuthentication = revokeProjects;
  assert.deepEqual((await client.listTools()).tools, []);
  server.store.delete('authorizations', token.family);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), publicToolNames, 'restoring the current grant restores discovery without reconnecting');
  afterAuthentication = () => server.store.revokeFamily(token.family);
  const revoked = textResult(await client.callTool({ name: 'inspect_runs', arguments: { run_id: event.id } }));
  assert.equal(revoked.error, 'credential_revoked'); assert.equal(revoked.outcomeUnknown, false);
  await assert.rejects(client.listTools());
});

test('MCP follow-ups after cold approval and engine handoff retain the original session and worktree', async t => {
  const { server, scopeA, root, connect } = await delegationHarness(t), { client } = await connect();
  const session = server.runtime.store.createSession(scopeA);
  server.runtime.store.saveSession({ ...session, harness: 'codex', vendorSessionId: 'original-codex-thread', worktreePath: root, branchName: 'homeagent/original' });
  const origin = server.runtime.store.enqueueEvent({ scopeKey: scopeA, source: 'test', dedupeKey: 'handoff-origin', sessionId: session.id, payload: { text: 'Original work' } }).event;
  const gate = new ApprovalGate(server.runtime.store, { hotWaitMs: 0 }); t.after(() => gate.close());
  const waiting = await gate.ask({ eventId: origin.id, sessionId: session.id, scopeKey: scopeA, harness: 'codex', toolName: 'Bash',
    toolArgs: { command: 'git push' }, worktreePath: root, riskReason: 'Publish' });
  const accepted = textResult(await client.callTool({ name: 'resolve_approval', arguments: { approval_id: waiting.approvalId!, decision: 'approve' } }));
  assert.equal(accepted.event.sessionId, session.id);
  const blocked = textResult(await client.callTool({ name: 'steer_or_reply', arguments: { run_id: origin.id, message: 'Wait for cold recovery', harness: 'claude' } }));
  assert.equal(blocked.error, 'approval_pending');
  server.runtime.store.saveSession({ ...server.runtime.store.getSession(session.id)!, status: 'idle', harness: 'claude', vendorSessionId: 'handoff-claude-session' });
  const reply = textResult(await client.callTool({ name: 'steer_or_reply', arguments: { run_id: origin.id, message: 'Continue in the original worktree', harness: 'codex' } }));
  assert.equal(reply.session_id, session.id);
  const queued = server.runtime.store.getEvent(reply.event_id)!;
  assert.equal(queued.sessionId, session.id); assert.equal(queued.payload.harness, 'codex');
  const inspected = textResult(await client.callTool({ name: 'inspect_runs', arguments: { run_id: reply.run_id, scope_key: scopeA } }));
  assert.equal(inspected.sessions[0].id, session.id); assert.equal(inspected.sessions[0].harness, 'claude', 'a queued handoff must not invent a completed engine change');
  assert.equal(inspected.sessions[0].vendorSessionId, 'handoff-claude-session');
  assert.equal(inspected.sessions[0].worktreePath, root); assert.equal(inspected.sessions[0].branchName, 'homeagent/original');
  assert.equal(server.runtime.store.listSessions(scopeA).length, 1);
});
