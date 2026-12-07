import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture, freePort, waitFor, setDeviceProjects } from './helpers.js';
import { createHomeServer } from '../src/server/app.js';
import { Agent } from '../src/runner/agent.js';
import { Tools } from '../src/runner/tools.js';
import { RunnerPermissions } from '../src/runner/permissions.js';
import { permissionProjectSchema, type AuthorizationPolicy, type GrantPermissions } from '../src/shared/permissions.js';
import { hash, secret, type ClientToken, type Device } from '../src/server/store.js';
import type { Principal, ToolResult } from '../src/shared/protocol.js';

const exec = promisify(execFile);
const data = (result: ToolResult) => JSON.parse(result.content[0]!.text);
const owner: Principal = { id: 'permission-owner', scopes: ['read', 'write', 'execute', 'git'], devices: null, projects: null, machineAccess: true, unrestrictedExecution: true };
test('Web edits existing client permissions and device limits without rotating credentials, and stops the exact authorization jobs', async t => {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  f.config.server = base; f.config.projects[0]!.commands = [];
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db: path.join(f.directory, 'server.sqlite'), password: 'permissions-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1 });
  await relay.listen();
  const deviceId = randomUUID(), deviceToken = secret();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'test', tokenHash: hash(deviceToken), revoked: false, paused: false, projects: [], platform: '', lastSeen: 0, created: Date.now() });
  setDeviceProjects(relay.store, deviceId, f.config);
  const agent = new Agent(f.config, { server: base, deviceId, token: deviceToken }, () => {}); agent.start();
  const family = randomUUID(), raw = relay.store.mintToken({ id: 'permission-owner', clientId: 'permission-test', family, scopes: ['read', 'write', 'execute'], devices: [deviceId], projects: ['workspace'], kind: 'pat', expires: Date.now() + 60000 });
  const client = new Client({ name: 'permission-test', version: '1' });
  t.after(async () => { await client.close(); await agent.close(); await relay.close(); await f.cleanup(); });
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${raw}` } } }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['delegate_run', 'handoff_work', 'inspect_runs', 'inspect_work', 'list_runners', 'resolve_approval', 'resolve_work_decision', 'resume_work', 'revise_work', 'steer_or_reply']);
  const call = (name: string, args: object = {}) => {
    const principal = relay.store.token(raw)!;
    return relay.hub.invoke(principal, name, { deviceId, projectId: 'workspace', ...args }, undefined,
      { family: principal.family, tokenHash: principal.tokenHash });
  };
  const login = await fetch(base + '/login', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'permissions-test-password' }), redirect: 'manual' });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as any;
  const api = (url: string, body: object, origin = base) => fetch(base + url, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': state.csrf }, body: JSON.stringify(body) });
  const outside = path.join(f.outside, 'setting.txt'); await writeFile(outside, 'device setting');
  const projects = state.devices[0].permissions.projects.map((project: object) => ({
    ...project, commandMode: 'unrestricted', filesystemScope: 'device', allowGitWrite: true,
    commandAliases: { verify: { executable: process.execPath, args: ['-e', 'console.log(process.env.HA_WEB_PROFILE)'] } },
    environmentProfiles: { web: { env: { HA_WEB_PROFILE: 'web-profile-delivered' }, inherit: [] } },
  }));
  assert.equal((await api(`/api/devices/${deviceId}/permissions`, { expectedRevision: 0, projects, durationMinutes: 15 }, 'https://other.example')).status, 403);
  assert.equal((await api(`/api/devices/${deviceId}/permissions`, { expectedRevision: 0, projects, durationMinutes: 15 })).status, 200);
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 1);
  assert.equal(data(await call('read_file', { path: outside })).error, 'path_escape', 'Old client grants must not gain machine access from a device edit');
  const discover = () => relay.hub.devices(relay.store.token(raw)!)[0]!.projects[0]!;
  const limited = await discover();
  const context = data(await call('get_project_context'));
  assert.equal(limited.commandMode, 'allowlist');
  assert.equal(limited.filesystemScope, 'project');
  assert.deepEqual(context.executionPolicy, limited.executionPolicy);
  assert.deepEqual(context.filesystemPolicy, limited.filesystemPolicy);
  assert.equal(context.project.commandMode, limited.commandMode);
  assert.equal(context.project.filesystemScope, limited.filesystemScope);
  assert.equal(limited.executionPolicy.configuredMode, 'unrestricted');
  assert.equal(limited.executionPolicy.limitedBy, 'authorization');
  // Admin views must retain the configured policy, not a particular client's grant.
  assert.equal(relay.hub.devices()[0]!.projects[0]!.commandMode, 'unrestricted');
  const deniedCommand = data(await call('run_command', { executable: process.execPath, args: ['-e', 'console.log("must-not-run")'] }));
  assert.equal(deniedCommand.error, 'command_denied');
  assert.equal(deniedCommand.executionPolicy.limitedBy, 'authorization');
  assert.match(deniedCommand.message, /client authorization/);
  const deniedPath = data(await call('read_file', { path: outside }));
  assert.equal(deniedPath.filesystemPolicy.limitedBy, 'authorization');
  assert.match(deniedPath.message, /client authorization/);
  const permissions: GrantPermissions = { scopes: ['read', 'write', 'execute', 'git'], devices: [deviceId], projectGrants: { [deviceId]: ['workspace'] }, tools: ['list_devices', 'get_project_context', 'read_file', 'run_command', 'start_process', 'read_process_output'], machineAccess: true, unrestrictedExecution: true };
  assert.equal((await api(`/api/authorizations/${family}/permissions`, { expectedRevision: 0, permissions: { ...permissions, machineAccess: false }, durationMinutes: 15 })).status, 200);
  const programsOnly = await discover();
  assert.equal(programsOnly.commandMode, 'unrestricted');
  assert.equal(programsOnly.filesystemScope, 'project');
  assert.equal(data(await call('run_command', { executable: process.execPath, args: ['-e', 'console.log("external-interpreter")'], waitMs: 20000 })).output.trim(), 'external-interpreter');
  const deniedCwd = data(await call('run_command', { executable: process.execPath, cwd: f.outside, args: ['-e', 'console.log("must-not-run")'] }));
  assert.equal(deniedCwd.error, 'path_escape');
  assert.equal(deniedCwd.filesystemPolicy.limitedBy, 'authorization');
  assert.equal((await api(`/api/authorizations/${family}/permissions`, { expectedRevision: 1, permissions: { ...permissions, unrestrictedExecution: false }, durationMinutes: 15 })).status, 200);
  const pathsOnly = await discover();
  assert.equal(pathsOnly.commandMode, 'allowlist');
  assert.equal(pathsOnly.filesystemScope, 'device');
  assert.equal(data(await call('read_file', { path: outside })).text, 'device setting');
  assert.equal(data(await call('run_command', { executable: process.execPath, cwd: f.outside })).error, 'command_denied');
  assert.equal((await api(`/api/authorizations/${family}/permissions`, { expectedRevision: 2, permissions, durationMinutes: 15 })).status, 200);
  assert.equal(data(await call('read_file', { path: outside })).text, 'device setting');
  const allowed = await discover(), allowedContext = data(await call('get_project_context'));
  assert.equal(allowed.commandMode, 'unrestricted');
  assert.equal(allowed.filesystemScope, 'device');
  assert.deepEqual(allowedContext.executionPolicy, allowed.executionPolicy);
  assert.deepEqual(allowedContext.filesystemPolicy, allowed.filesystemPolicy);
  assert.equal(allowed.executionPolicy.limitedBy, null);
  const external = data(await call('run_command', { executable: process.execPath, cwd: f.outside, args: ['-e', 'console.log(process.cwd())'], waitMs: 20000 }));
  assert.equal(external.state, 'exited');
  assert.equal(external.exitCode, 0);
  assert.equal(external.output.trim(), f.outside);
  // A separately installed interpreter is outside the project; no training is run.
  let python: string | undefined;
  try { python = (await exec(process.env.HOMEAGENT_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'import sys; print(sys.executable)'])).stdout.trim(); }
  catch (error) {
    if (process.env.HOMEAGENT_TEST_PYTHON) throw error;
    t.diagnostic('Python unavailable; external executable coverage uses Node.');
  }
  if (python) {
    const probe = data(await call('run_command', { executable: python, cwd: f.outside, args: ['-c', 'import os; print(os.getcwd())'], waitMs: 20000 }));
    assert.equal(probe.exitCode, 0);
    assert.equal(probe.output.trim(), f.outside);
  }

  assert.equal(data(await call('run_command', { executable: process.execPath, args: ['-e', 'console.log("web-permissions")'], waitMs: 20000 })).state, 'exited');
  assert.equal(data(await call('run_command', { executable: 'verify', environment: 'web', waitMs: 20000 })).output.trim(), 'web-profile-delivered');
  await assert.rejects(call('git_status'), { code: 'tool_forbidden' });
  assert.deepEqual((await client.listTools()).tools, [], 'An authorization limited to internal Runner tools must not expose delegation tools');
  const job = data(await call('start_process', { executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }));
  assert.ok(job.id);
  assert.equal((await api(`/api/authorizations/${family}/permissions`, { expectedRevision: 3, permissions: { ...permissions, scopes: ['read'], machineAccess: false, unrestrictedExecution: false }, durationMinutes: null })).status, 200);
  await waitFor(() => agent.tools.processes.snapshot().find(item => item.id === job.id)?.state === 'stopped');
  assert.equal(data(await call('read_file', { path: outside })).error, 'path_escape');
  await assert.rejects(call('run_command', { executable: process.execPath }), { code: 'forbidden' });
  assert.deepEqual(relay.store.get<ClientToken>('tokens', hash(raw))!.scopes, ['read', 'write', 'execute'], 'Effective temporary grants must not be written into base token rows');
  assert.equal((await api(`/api/authorizations/${family}/permissions`, { expectedRevision: 0, permissions, durationMinutes: 15 })).status, 409);
  assert.equal((await api(`/api/devices/${deviceId}/permissions`, { expectedRevision: 1, projects: [], durationMinutes: null })).status, 200);
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 2);
  assert.deepEqual(agent.tools.policy.config.projects, []);
});

test('temporary Runner permissions expire locally, restore the permanent policy and keep private state inaccessible', async t => {
  const f = await fixture(), tools = new Tools(f.config);
  const configuration = path.join(f.directory, 'private-config.json');
  f.config.protectedPaths = [configuration];
  await writeFile(configuration, 'private configuration'); await writeFile(path.join(f.stateDir, 'private.txt'), 'credential');
  await writeFile(path.join(f.outside, 'setting.txt'), 'setting');
  let changed = false;
  const permanent = f.config.projects.map(project => ({ ...project, commands: [], allowGitWrite: false }));
  const manager = new RunnerPermissions(f.config, tools, async () => {}, () => { changed = true; });
  t.after(async () => { manager.close(); await tools.close(); await f.cleanup(); });
  await manager.apply({ revision: 1, projects: permanent, expiresAt: null, fallbackProjects: permanent });
  const trusted = permanent.map(project => ({ ...project, commandMode: 'unrestricted' as const, filesystemScope: 'device' as const, deniedNames: [] }));
  await manager.apply({ revision: 2, projects: trusted, expiresAt: Date.now() + 500, fallbackProjects: permanent });
  const call = (name: string, args: object) => tools.invoke(name, { projectId: 'workspace', ...args }, owner);
  assert.equal(data(await call('read_file', { path: path.join(f.outside, 'setting.txt') })).text, 'setting');
  assert.equal(data(await call('read_file', { path: configuration })).error, 'private_state');
  assert.equal(data(await call('read_file', { path: path.join(f.stateDir, 'private.txt') })).error, 'private_state');
  await waitFor(() => changed);
  assert.equal(f.config.projects[0]!.commandMode, 'allowlist');
  assert.deepEqual(f.config.projects[0]!.commands, []);
  assert.equal(data(await call('read_file', { path: path.join(f.outside, 'setting.txt') })).error, 'path_escape');
  await assert.rejects(manager.apply({ revision: 1, projects: trusted, expiresAt: null, fallbackProjects: permanent }), /older/);
  await manager.reset();
  assert.deepEqual(f.config.projects, [], 'Disconnect must revoke all projects without a local fallback');
  await manager.apply({ revision: 3, projects: permanent, expiresAt: null, fallbackProjects: permanent });
  await assert.rejects(manager.apply({ revision: 4, projects: [{ ...permanent[0]!, root: path.join(f.outside, 'missing') }], expiresAt: null, fallbackProjects: permanent }));
  assert.deepEqual(f.config.projects, [], 'A failed policy must not retain the previous project authority');
});

test('temporary client elevation does not persist through OAuth refresh and explicit scope narrowing remains effective', async t => {
  const f = await fixture(), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db: path.join(f.directory, 'server.sqlite'), password: 'permissions-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1 });
  await relay.listen(); t.after(async () => { await relay.close(); await f.cleanup(); });
  const registered = await fetch(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [base + '/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  const client = await registered.json() as any, code = secret(), deviceId = randomUUID();
  relay.store.put('codes', hash(code), { id: `oauth:${client.client_id}`, clientId: client.client_id, scopes: ['read'], devices: [deviceId], projects: ['workspace'], challenge: 'unused', redirect: base + '/callback', resource: base + '/mcp', expires: Date.now() + 60000 });
  const initial = await relay.oauth.exchangeAuthorizationCode(client, code, undefined, base + '/callback');
  const family = relay.store.get<ClientToken>('tokens', hash(initial.refresh_token!))!.family;
  const permissions: GrantPermissions = { scopes: ['read', 'execute'], devices: [deviceId], projectGrants: { [deviceId]: ['workspace'] }, tools: null, machineAccess: true, unrestrictedExecution: true };
  relay.store.put('authorizations', family, { revision: 1, temporary: { permissions, expiresAt: Date.now() + 60000 } } satisfies AuthorizationPolicy);
  const rotated = await relay.oauth.exchangeRefreshToken(client, initial.refresh_token!);
  assert.equal(rotated.scope, 'read execute');
  assert.deepEqual(relay.store.get<ClientToken>('tokens', hash(rotated.access_token))!.scopes, ['read']);
  const narrow = await relay.oauth.exchangeRefreshToken(client, rotated.refresh_token!, ['read']);
  assert.equal(narrow.scope, 'read');
  const policy = relay.store.get<AuthorizationPolicy>('authorizations', family)!;
  policy.temporary!.expiresAt = Date.now() - 1; relay.store.put('authorizations', family, policy); relay.store.expireAuthorizations();
  const verified = await relay.oauth.verifyAccessToken(narrow.access_token);
  assert.deepEqual(verified.extra.principal.scopes, ['read']);
  assert.equal(verified.extra.principal.machineAccess, undefined);
  assert.equal(relay.store.get<AuthorizationPolicy>('authorizations', family)!.temporary, undefined);
});

test('Runner independently stops a job when its temporary client grant expires', async t => {
  const f = await fixture(), tools = new Tools(f.config);
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const authorizationId = randomUUID();
  const job = data(await tools.invoke('start_process', { projectId: 'workspace', executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }, { ...owner, authorizationId, authorizationExpiresAt: Date.now() + 500 }));
  assert.ok(job.id);
  await waitFor(() => tools.processes.snapshot().find(item => item.id === job.id)?.state === 'stopped');
  assert.equal(tools.processes.snapshot().find(item => item.id === job.id)!.authorizationId, authorizationId);
});

test('controlled Git tools select a nested repository without opening the command allowlist, and reject unauthorized network transports', async t => {
  const f = await fixture(); f.config.projects[0]!.commands = [];
  const tools = new Tools(f.config), nested = path.join(f.root, 'fabd2');
  await mkdir(nested);
  t.after(async () => { await tools.close(); await f.cleanup(); });
  await exec('git', ['-C', nested, 'init']);
  await exec('git', ['-C', nested, 'config', 'user.name', 'Permission Test']);
  await exec('git', ['-C', nested, 'config', 'user.email', 'test@localhost']);
  await writeFile(path.join(nested, 'file.txt'), 'nested repository');
  const call = (name: string, args: object = {}) => tools.invoke(name, { projectId: 'workspace', repository: 'fabd2', ...args }, owner);
  assert.ok((await call('git_status')).content[0]!.text.includes('file.txt'));
  assert.equal((await call('git_add', { paths: ['file.txt'] })).isError, undefined);
  assert.equal((await call('git_commit', { message: 'initial' })).isError, undefined);
  assert.equal(data(await call('git_fetch')).error, 'git_network_disabled');
  f.config.projects[0]!.allowGitNetwork = true;
  await exec('git', ['-C', nested, 'remote', 'add', 'origin', f.outside]);
  assert.equal(data(await call('git_fetch')).error, 'git_protocol');
  assert.equal(data(await call('git_push')).error, 'git_push_disabled');
  assert.equal(data(await call('git_status', { repository: '../outside' })).error, 'path_escape');
  assert.equal((await tools.invoke('run_command', { projectId: 'workspace', executable: 'git', args: ['status'] }, owner)).isError, true);
  assert.equal(await readFile(path.join(nested, 'file.txt'), 'utf8'), 'nested repository');
  assert.ok(permissionProjectSchema.parse({ id: 'nested', name: 'Nested', root: nested }).allowGitNetwork === false);
});

test('controlled fetch, fast-forward pull and separately enabled push work through an owned SSH transport without general execution permission', async t => {
  const f = await fixture(), nested = path.join(f.root, 'fabd2'), remote = path.join(f.outside, 'remote.git'), publisher = path.join(f.outside, 'publisher');
  await mkdir(nested);
  f.config.projects[0]!.commands = []; f.config.projects[0]!.allowGitNetwork = true;
  const tools = new Tools(f.config);
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const git = async (directory: string, ...args: string[]) => (await exec('git', ['-C', directory, ...args])).stdout.trim();
  await exec('git', ['init', '--bare', remote]);
  await git(nested, 'init', '-b', 'main');
  await git(nested, 'config', 'user.name', 'Permission Test'); await git(nested, 'config', 'user.email', 'test@localhost');
  await writeFile(path.join(nested, 'file.txt'), 'initial');
  await git(nested, 'add', '.'); await git(nested, 'commit', '-m', 'initial');
  await git(nested, 'remote', 'add', 'origin', remote); await git(nested, 'push', '-u', 'origin', 'main');
  await exec('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  await exec('git', ['clone', remote, publisher]);
  await git(publisher, 'config', 'user.name', 'Publisher'); await git(publisher, 'config', 'user.email', 'publisher@localhost');
  await writeFile(path.join(publisher, 'file.txt'), 'remote update');
  await git(publisher, 'add', '.'); await git(publisher, 'commit', '-m', 'remote update'); await git(publisher, 'push');
  // Local Git's configured SSH command carries real pack traffic to a fixture bare repo.
  // No external host or credentials are contacted.
  const transport = path.join(f.directory, 'ssh-transport.mjs');
  await writeFile(transport, `import{spawn}from'node:child_process';const kind=process.argv.some(a=>a.includes('git-receive-pack'))?'receive-pack':'upload-pack';const c=spawn('git',[kind,${JSON.stringify(remote)}],{stdio:'inherit',windowsHide:true});c.on('error',()=>process.exit(127));c.on('exit',code=>process.exit(code??1));`);
  const quote = (filename: string) => `"${filename.split(path.sep).join('/')}"`;
  await git(nested, 'config', 'core.sshCommand', `${quote(process.execPath)} ${quote(transport)}`);
  await git(nested, 'config', 'ssh.variant', 'simple');
  await git(nested, 'remote', 'set-url', 'origin', 'ssh://test@fixture.invalid/repository');
  const call = (name: string, args: object = {}) => tools.invoke(name, { projectId: 'workspace', repository: 'fabd2', ...args }, owner);
  const fetched = await call('git_fetch'); assert.ok(!fetched.isError, fetched.content[0]!.text);
  const pulled = await call('git_pull'); assert.ok(!pulled.isError, pulled.content[0]!.text);
  assert.equal(await readFile(path.join(nested, 'file.txt'), 'utf8'), 'remote update');
  await writeFile(path.join(nested, 'file.txt'), 'local update');
  await call('git_add', { paths: ['file.txt'] });
  const committed = await call('git_commit', { message: 'local update' }); assert.ok(!committed.isError, committed.content[0]!.text);
  assert.equal(data(await call('git_push')).error, 'git_push_disabled');
  f.config.projects[0]!.allowGitPush = true;
  const pushed = await call('git_push'); assert.ok(!pushed.isError, pushed.content[0]!.text);
  assert.equal((await exec('git', ['--git-dir', remote, 'rev-parse', 'main'])).stdout.trim(), await git(nested, 'rev-parse', 'HEAD'));
  assert.deepEqual(f.config.projects[0]!.commands, []);
});
