import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Agent, processFailureEvent } from '../src/runner/agent.js';
import { ClaudeCliBridge, buildClaudeArgs, parseClaudeOutput } from '../src/runner/cli-bridge.js';
import { runnerConfigSchema } from '../src/runner/config.js';
import { Tools } from '../src/runner/tools.js';
import { assertBackgroundAccess, backgroundErrorCode, createBackgroundInvoker, runWatchProbe, type BackgroundInvoker } from '../src/runner/watch-probe.js';
import { AppError, RUNNER_PROTOCOL, agentMessageSchema, llmGenerateSchema, relayMessageSchema, result, runtimeAuthorizationsSchema, runtimeEventSchema, watchProbeSchema, type AgentMessage, type JobView, type LlmGenerateMessage, type Principal, type WatchProbeMessage } from '../src/shared/protocol.js';
import { fixture, waitFor } from './helpers.js';
import { formatCliRequest, parseCliResponse } from '../src/runtime/llm-driver.js';

const owner: Principal = { id: 'runtime-owner', scopes: ['read', 'execute'], devices: ['device'], projects: ['workspace'] };
const probe = (overrides: Partial<WatchProbeMessage> = {}): WatchProbeMessage => ({ type: 'watch_probe', id: randomUUID(), projectId: 'workspace', executable: process.execPath, args: ['-e', 'process.stdout.write("ready")'], principal: owner, ...overrides });
const inference = (overrides: Partial<LlmGenerateMessage> = {}): LlmGenerateMessage => ({ type: 'llm_generate', id: randomUUID(), projectId: 'workspace', prompt: JSON.stringify({ tools: [{ name: 'memory_read' }], messages: [{ role: 'user', content: 'Inspect status' }] }), principal: owner, ...overrides });
const fingerprint = (output: string, exitCode = 0, signal: string | null = null) => createHash('sha256').update(JSON.stringify([output, exitCode, signal])).digest('hex');

function receipt(output = '', finished = true, exitCode = 0, id = randomUUID()) {
  return { id, state: finished ? exitCode === 0 ? 'exited' : 'failed' : 'running', ...(finished ? { finished: Date.now(), exitCode, signal: null } : {}), output, outputBytes: Buffer.byteLength(output), totalOutputBytes: Buffer.byteLength(output), truncated: false };
}
function completedInvoker(output: string, exitCode = 0) {
  const job = receipt(output, true, exitCode);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const invoker: BackgroundInvoker = { async invoke(name, args) { calls.push({ name, args }); return result(job); } };
  return { invoker, calls, job };
}

test('background protocol exports validate UUIDs, exact frames, byte bounds and short probe deadlines', () => {
  assert.equal(relayMessageSchema.parse(probe()).type, 'watch_probe');
  assert.equal(relayMessageSchema.parse(inference()).type, 'llm_generate');
  for (const change of [{ id: 'bad' }, { timeoutMs: 99 }, { timeoutMs: 10001 }, { executable: 'node\0secret' }, { args: ['bad\0argument'] }, { cwd: '../escape', shell: true }]) assert.equal(watchProbeSchema.safeParse({ ...probe(), ...change }).success, false);
  assert.equal(llmGenerateSchema.safeParse(inference({ claudeSessionId: '../../secret' })).success, false);
  assert.equal(llmGenerateSchema.safeParse(inference({ prompt: 'x'.repeat(768 * 1024) })).success, true);
  assert.equal(llmGenerateSchema.safeParse(inference({ prompt: '界'.repeat(300000) })).success, false);
  assert.equal(agentMessageSchema.safeParse({ type: 'watch_probe_result', id: randomUUID(), hash: '' }).success, false);
  assert.equal(agentMessageSchema.safeParse({ type: 'watch_probe_result', id: randomUUID(), hash: 'a'.repeat(64), output: 'secret' }).success, false);
  assert.equal(agentMessageSchema.safeParse({ type: 'watch_probe_result', id: randomUUID(), hash: '', error: 'timeout' }).success, true);
  assert.equal(runtimeAuthorizationsSchema.safeParse({ type: 'runtime_authorizations', authorizations: [{ id: 'client-family', revision: 1 }] }).success, false);
  assert.equal(runtimeAuthorizationsSchema.safeParse({ type: 'runtime_authorizations', authorizations: [{ id: 'runtime:x', revision: 1 }, { id: 'runtime:x', revision: 2 }] }).success, false);
  assert.equal(runtimeAuthorizationsSchema.safeParse({ type: 'runtime_authorizations', authorizations: Array.from({ length: 1001 }, (_, i) => ({ id: `runtime:${i}`, revision: i })) }).success, false);
});

test('background access intersects identity, project pairs, scopes, tool grants and expiry; Assist cannot enter', () => {
  assertBackgroundAccess(owner, 'device', 'workspace', ['run_command', 'wait_process', 'stop_process']);
  for (const principal of [
    { ...owner, devices: ['other'] }, { ...owner, projects: ['other'] },
    { ...owner, projectGrants: { device: ['other'] } }, { ...owner, bindingMode: 'none' as const },
    { ...owner, scopes: ['read'] as Principal['scopes'] }, { ...owner, agentRole: 'observer' as const },
    { ...owner, tools: ['run_command'] }, { ...owner, credentialExpiresAt: Date.now() - 1 },
    { ...owner, authorizationExpiresAt: Date.now() - 1 },
    { ...owner, assist: { sessionId: randomUUID(), localConsentRevision: 1 } },
  ]) assert.throws(() => assertBackgroundAccess(principal, 'device', 'workspace', ['run_command', 'wait_process', 'stop_process']));
});

test('probe fingerprints are stable over output and exit status and return no raw output', async () => {
  const secret = 'TOKEN=do-not-return-this-value\n', fake = completedInvoker(secret);
  const first = await runWatchProbe(fake.invoker, probe());
  assert.deepEqual(first, { hash: fingerprint(secret) });
  assert.deepEqual(await runWatchProbe(fake.invoker, probe()), first);
  assert.notDeepEqual(await runWatchProbe(completedInvoker(secret, 1).invoker, probe()), first);
  assert.notDeepEqual(await runWatchProbe(completedInvoker(secret + 'changed').invoker, probe()), first);
  assert.ok(!JSON.stringify(first).includes(secret));
  assert.equal(fake.calls.filter(call => call.name === 'run_command').length, 2);
  assert.deepEqual(fake.calls[0]!.args.args, probe().args);
  assert.equal(fake.calls[0]!.args.timeoutMs, 10000);
});

test('probe output overflow stops the admitted process instead of fingerprinting a truncated tail', async () => {
  const job = receipt('', false), calls: string[] = [];
  const invoker: BackgroundInvoker = { async invoke(name) {
    calls.push(name);
    if (name === 'run_command') return result(job);
    if (name === 'stop_process') return result({ id: job.id, finished: Date.now(), state: 'stopped' });
    return result({ ...job, totalOutputBytes: 65537, outputBytes: 65536, output: 'x'.repeat(65536) });
  } };
  await assert.rejects(runWatchProbe(invoker, probe()), { code: 'output_limit' });
  assert.deepEqual(calls, ['run_command', 'wait_process', 'stop_process']);
});

for (const reason of ['cancel', 'timeout'] as const) test(`probe ${reason} stops and awaits cleanup without restarting execution`, async () => {
  const job = receipt('', false), calls: string[] = [], entered = Promise.withResolvers<void>(), controller = new AbortController();
  const invoker: BackgroundInvoker = { async invoke(name, _args, _principal, signal) {
    calls.push(name);
    if (name === 'run_command') return result(job);
    if (name === 'stop_process') return result({ state: 'stopped', finished: Date.now() });
    entered.resolve();
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new Error('sensitive internal command arguments'));
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    });
  } };
  const running = runWatchProbe(invoker, probe({ timeoutMs: reason === 'timeout' ? 100 : 10000 }), controller.signal);
  await entered.promise;
  if (reason === 'cancel') controller.abort();
  await assert.rejects(running, { code: reason === 'cancel' ? 'cancelled' : 'timeout' });
  assert.equal(calls.filter(name => name === 'run_command').length, 1);
  assert.equal(calls.at(-1), 'stop_process');
});

test('a cancelled probe never admits a new process and untrusted errors are not forwarded', async () => {
  const fake = completedInvoker('unused');
  await assert.rejects(runWatchProbe(fake.invoker, probe(), AbortSignal.abort()), { code: 'cancelled' });
  assert.equal(fake.calls.length, 0);
  assert.equal(backgroundErrorCode(new Error('api-key=secret')), 'background_failed');
  assert.equal(backgroundErrorCode(new AppError('secret_key_value', 'secret')), 'background_failed');
  assert.equal(backgroundErrorCode(new AppError('command_denied', 'secret command line')), 'command_denied');
});

test('real Node probes preserve literal argv and hash stdout/stderr without exposing it', async t => {
  const f = await fixture(), tools = new Tools(f.config, 'device');
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const invoker = createBackgroundInvoker(tools, 'device', () => {});
  const literal = '$(touch never-executed); & "quoted"\n中文';
  const output = await runWatchProbe(invoker, probe({ args: ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("stderr")', literal] }));
  assert.deepEqual(output, { hash: fingerprint(literal + 'stderr') });
  assert.ok(tools.processes.snapshot().every(job => job.finished));
});

test('internal probe failures do not recurse, while autonomous background process failures remain deliverable', async t => {
  const f = await fixture(), tools = new Tools(f.config, 'device');
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const invoker = createBackgroundInvoker(tools, 'device', () => {});
  await runWatchProbe(invoker, probe({ args: ['-e', 'process.exitCode=9'] }));
  await waitFor(() => tools.processes.snapshot().some(job => job.state === 'failed'));
  assert.equal(tools.processes.pendingFailureEvents().length, 0, 'probe failure is already returned to its caller');

  const runtimeOwner: Principal = { ...owner, id: 'runtime:scope' };
  const started = await tools.invoke('start_process', { projectId: 'workspace', executable: process.execPath, args: ['-e', 'process.exitCode=7'] }, runtimeOwner);
  assert.equal(started.isError, undefined);
  await waitFor(() => tools.processes.pendingFailureEvents().length === 1);
  assert.equal(tools.processes.pendingFailureEvents()[0]!.job.owner, 'runtime:scope');
});

test('real background admission preserves command permissions and restricts device-wide cwd grants to the project', async t => {
  const f = await fixture(), tools = new Tools(f.config, 'device');
  t.after(async () => { await tools.close(); await f.cleanup(); });
  f.config.projects[0]!.filesystemScope = 'device';
  const wide = { ...owner, machineAccess: true, unrestrictedExecution: true };
  const invoker = createBackgroundInvoker(tools, 'device', () => {});
  await assert.rejects(runWatchProbe(invoker, probe({ principal: wide, cwd: f.outside })), { code: 'path_escape' });
  await assert.rejects(runWatchProbe(invoker, probe({ executable: 'unconfigured-program' })), { code: 'command_denied' });
  f.config.projects[0]!.readOnly = true;
  await assert.rejects(runWatchProbe(invoker, probe()), { code: 'read_only' });
  assert.equal(tools.processes.snapshot().length, 0);
});

test('cancellation racing the process admission receipt still reaps the real process tree', async t => {
  const f = await fixture(), tools = new Tools(f.config, 'device'), controller = new AbortController();
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const start = tools.processes.start.bind(tools.processes);
  t.mock.method(tools.processes, 'start', async (...args: Parameters<typeof start>) => {
    const admitted = await start(...args);
    controller.abort();
    return admitted;
  });
  await assert.rejects(runWatchProbe(createBackgroundInvoker(tools, 'device', () => {}), probe({ args: ['-e', 'setInterval(()=>{},1000)'] }), controller.signal), { code: 'cancelled' });
  assert.equal(tools.processes.snapshot().length, 1);
  assert.ok(tools.processes.snapshot().every(job => job.finished && job.state === 'stopped'));
});

function fakeCli() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const job = receipt('', false);
  let session = '', input = '';
  const invoker: BackgroundInvoker = { async invoke(name, args) {
    calls.push({ name, args });
    if (name === 'run_command') {
      const argv = args.args as string[], index = argv.includes('--resume') ? argv.indexOf('--resume') : argv.indexOf('--session-id');
      session = argv[index + 1]!;
      return result(job);
    }
    if (name === 'write_process_input') { input += Buffer.from(String(args.input)).toString('utf8'); return result({ sent: Buffer.byteLength(String(args.input)) }); }
    const output = JSON.stringify({ is_error: false, session_id: session, result: JSON.stringify({ content: 'Status checked', toolCalls: [{ id: 'call_1', name: 'memory_read', args: { path: 'MEMORY.md' } }] }) });
    return result(receipt(output, true, 0, job.id));
  } };
  return { invoker, calls, input: () => input };
}

test('CLI bridge is inference-only, isolates ambient configuration, sends prompts on stdin and binds resume sessions', async () => {
  const bridge = new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 }), fake = fakeCli();
  const request = inference({ principal: { ...owner, authorizationId: 'runtime:x', authorizationRevision: 1 } });
  const response = await bridge.generate(fake.invoker, request);
  assert.equal(JSON.parse(response.text).toolCalls[0].name, 'memory_read');
  assert.ok(JSON.parse(response.text).usage.inputTokens > 0 && JSON.parse(response.text).usage.outputTokens > 0);
  const argv = fake.calls.find(call => call.name === 'run_command')!.args.args as string[];
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
  assert.ok(argv.includes('--strict-mcp-config') && argv.includes('--safe-mode') && argv.includes('--disable-slash-commands'));
  assert.equal(argv[argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.equal(argv[argv.indexOf('--disallowedTools') + 1], '*');
  assert.ok(!argv.some(arg => arg.includes('dangerously-skip-permissions') || arg.includes('Inspect status')));
  assert.match(fake.input(), /Inspect status/);
  assert.equal(fake.calls.findLast(call => call.name === 'write_process_input')!.args.close, true);
  const resumed = fakeCli();
  assert.equal((await bridge.generate(resumed.invoker, { ...request, id: randomUUID(), claudeSessionId: response.claudeSessionId })).claudeSessionId, response.claudeSessionId);
  assert.ok((resumed.calls[0]!.args.args as string[]).includes('--resume'));
  await assert.rejects(bridge.generate(fakeCli().invoker, { ...request, claudeSessionId: response.claudeSessionId, principal: { ...request.principal, id: 'other-owner' } }), { code: 'cli_session_forbidden' });
  await assert.rejects(bridge.generate(fakeCli().invoker, { ...request, claudeSessionId: response.claudeSessionId, projectId: 'other' }), { code: 'cli_session_forbidden' });
  bridge.revokeAuthorization('runtime:x');
  await assert.rejects(bridge.generate(fakeCli().invoker, { ...request, claudeSessionId: response.claudeSessionId }), { code: 'cli_session_forbidden' });
});

test('CLI bridge refuses implicit executables, overrides, unknown sessions and invalid model envelopes', async () => {
  await assert.rejects(new ClaudeCliBridge({ cliTimeoutMs: 10000 }).generate(fakeCli().invoker, inference()), { code: 'cli_disabled' });
  const bridge = new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 });
  await assert.rejects(bridge.generate(fakeCli().invoker, inference({ executable: 'other-program' })), { code: 'cli_executable_mismatch' });
  await assert.rejects(bridge.generate(fakeCli().invoker, inference({ claudeSessionId: randomUUID() })), { code: 'cli_session_forbidden' });
  const session = randomUUID();
  for (const output of ['raw secret CLI error', JSON.stringify({ result: '{}', session_id: session }), JSON.stringify({ is_error: true, session_id: session, result: 'api-key' }), JSON.stringify({ session_id: randomUUID(), result: JSON.stringify({ content: 'hello', toolCalls: [] }) })]) assert.throws(() => parseClaudeOutput(output, session), { code: 'cli_invalid_output' });
  assert.throws(() => buildClaudeArgs('--inject'), /UUID/);
  assert.equal(runnerConfigSchema.safeParse({ server: 'https://example.com', cliTimeoutMs: 300001 }).success, false);
});

test('CLI usage matches the neutral driver, prefers native cached usage and conservatively fills missing telemetry', async () => {
  const session = randomUUID(), neutral = { content: 'Done', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
  const output = JSON.stringify({ session_id: session, result: JSON.stringify(neutral), usage: { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } });
  const native = parseCliResponse(parseClaudeOutput(output, session, 9000).text);
  assert.deepEqual(native.usage, { inputTokens: 60, outputTokens: 4 });
  const fallback = parseCliResponse(parseClaudeOutput(JSON.stringify({ session_id: session, result: JSON.stringify(neutral) }), session, 9000).text);
  assert.ok(fallback.usage.inputTokens >= 9000 && fallback.usage.outputTokens > 0);
  const prompt = formatCliRequest({ system: 'Read status only.', messages: [{ role: 'user', content: 'Inspect status' }], tools: [{ name: 'memory_read', description: 'Read memory', inputSchema: { type: 'object' } }] });
  const generated = await new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 }).generate(fakeCli().invoker, inference({ prompt }));
  assert.equal(parseCliResponse(generated.text).content, 'Status checked');
});

test('CLI cancellation releases a blocked stdin write by stopping the process tree immediately', async () => {
  const job = receipt('', false), entered = Promise.withResolvers<void>(), pending = Promise.withResolvers<ReturnType<typeof result>>(), controller = new AbortController();
  let stopped = 0;
  const invoker: BackgroundInvoker = { async invoke(name) {
    if (name === 'run_command') return result(job);
    if (name === 'write_process_input') { entered.resolve(); return pending.promise; }
    if (name === 'stop_process') { stopped++; pending.reject(new Error('stdin closed')); return result({ finished: Date.now() }); }
    throw new Error('Unexpected wait');
  } };
  const generating = new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 }).generate(invoker, inference(), controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(generating, { code: 'cancelled' });
  assert.equal(stopped, 1);
});

test('large CLI stdin prompts retain Unicode code points across bounded writes', async () => {
  const fake = fakeCli(), prompt = `status: ${'😀'.repeat(20000)}`;
  await new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 }).generate(fake.invoker, inference({ prompt }));
  assert.ok(fake.input().endsWith(prompt + '\n'));
  assert.ok(fake.calls.filter(call => call.name === 'write_process_input').every(call => Buffer.byteLength(String(call.args.input)) <= 65536));
});

test('CLI executable aliases cannot prepend tool or extension flags', async t => {
  const f = await fixture(), tools = new Tools(f.config, 'device');
  t.after(async () => { await tools.close(); await f.cleanup(); });
  f.config.projects[0]!.commandAliases.claude = { executable: process.execPath, args: ['--tools', 'Bash'] };
  const bridge = new ClaudeCliBridge({ cliExecutable: 'claude', cliTimeoutMs: 10000 });
  await assert.rejects(bridge.generate(createBackgroundInvoker(tools, 'device', () => {}, false), inference()), { code: 'cli_alias_forbidden' });
  assert.equal(tools.processes.snapshot().length, 0);
});

test('process failure events carry bounded identity/status metadata and exclude stdout, error text and Assist', () => {
  const job: JobView = { id: randomUUID(), owner: 'runtime-owner', projectId: 'workspace', executable: 'node', revision: 4, started: Date.now() - 1, finished: Date.now(), state: 'failed', exitCode: 7, outputBytes: 9000, totalOutputBytes: 9000, truncated: false, authorizationId: 'runtime:x', authorizationRevision: 2 };
  const event = processFailureEvent({ ...job, output: 'SECRET=never-send', error: 'private error details' } as JobView);
  assert.equal(event.payload.jobId, job.id);
  assert.equal(event.payload.owner, job.owner);
  assert.equal(event.payload.authorizationRevision, 2);
  assert.deepEqual(event.payload.lines, ['Process failed with exit code 7.']);
  assert.ok(!JSON.stringify(event).includes('SECRET') && !JSON.stringify(event).includes('private error'));
  assert.equal(runtimeEventSchema.safeParse({ ...event, payload: { ...event.payload, lines: Array(81).fill('line') } }).success, false);
  assert.throws(() => processFailureEvent({ ...job, state: 'running' }));
  assert.throws(() => processFailureEvent({ ...job, assist: { sessionId: randomUUID(), localConsentRevision: 1 } }));
});

async function runnerConnection(t: TestContext) {
  const f = await fixture(), projects = structuredClone(f.config.projects), deviceId = randomUUID(), token = 'test-device-credential';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/runner' });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback address');
  f.config.server = `http://127.0.0.1:${address.port}`;
  const frames: AgentMessage[] = [], connected = Promise.withResolvers<WebSocket>();
  let headers: Record<string, string | string[] | undefined> = {};
  server.on('connection', (socket, request) => {
    headers = request.headers;
    socket.on('message', raw => {
      const message = agentMessageSchema.parse(JSON.parse(raw.toString()));
      frames.push(message);
      if (message.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId, permissions: { revision: 1, projects, fallbackProjects: projects, expiresAt: null }, authorizations: [{ id: 'client-family', revision: 4 }] }));
    });
    connected.resolve(socket);
  });
  const agent = new Agent(f.config, { deviceId, token, server: f.config.server }, () => {});
  t.after(async () => { await agent.close(); for (const socket of server.clients) socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); });
  agent.start();
  const socket = await connected.promise;
  await waitFor(() => frames.find(frame => frame.type === 'permissions_applied'));
  assert.equal(headers.authorization, `Bearer ${token}`);
  assert.equal(headers['x-device-id'], deviceId);
  const principal: Principal = { ...owner, devices: [deviceId], projectGrants: { [deviceId]: ['workspace'] }, authorizationId: 'client-family', authorizationRevision: 4 };
  async function send(frame: WatchProbeMessage | LlmGenerateMessage) {
    socket.send(JSON.stringify(frame));
    return waitFor(() => frames.find(item => (item.type === 'watch_probe_result' || item.type === 'llm_result') && item.id === frame.id), 15000);
  }
  return { f, agent, socket, frames, principal, send };
}

test('authenticated outbound Runner handles background frames, legacy calls and live runtime authorization revisions', { timeout: 60000 }, async t => {
  const h = await runnerConnection(t);
  const hello = h.frames.find(frame => frame.type === 'hello')!;
  assert.ok(hello.capabilities.includes('watch_probe') && hello.capabilities.includes('runtime_authorizations'));
  assert.ok(!hello.capabilities.includes('llm_generate'));
  const scoped: Principal = { ...h.principal, authorizationId: 'runtime:project', authorizationRevision: 1 };
  assert.equal((await h.send(probe({ principal: { ...h.principal, authorizationId: undefined, authorizationRevision: undefined } }))).error, 'authorization_revoked');
  assert.equal((await h.send(probe({ principal: scoped }))).error, 'authorization_revoked');
  h.socket.send(JSON.stringify({ type: 'runtime_authorizations', authorizations: [{ id: 'runtime:project', revision: 1 }] }));
  const success = await h.send(probe({ principal: scoped }));
  assert.equal(success.type, 'watch_probe_result');
  assert.equal(success.type === 'watch_probe_result' ? success.hash : '', fingerprint('ready'));
  assert.equal((await h.send(probe({ principal: { ...scoped, authorizationRevision: 0 } }))).error, 'stale_authorization');
  const long = probe({ principal: scoped, args: ['-e', 'setInterval(()=>{},1000)'] });
  h.socket.send(JSON.stringify(long));
  await waitFor(() => h.agent.tools.processes.snapshot().find(job => job.authorizationId === 'runtime:project' && !job.finished));
  h.socket.send(JSON.stringify({ type: 'runtime_authorizations', authorizations: [{ id: 'runtime:project', revision: 2 }] }));
  const cancelled = await waitFor(() => h.frames.find(frame => frame.type === 'watch_probe_result' && frame.id === long.id), 15000);
  assert.equal(cancelled.type === 'watch_probe_result' ? cancelled.error : '', 'cancelled');
  assert.ok(h.agent.tools.processes.snapshot().every(job => job.finished));
  assert.equal((await h.send(probe({ principal: scoped }))).error, 'stale_authorization');
  h.socket.send(JSON.stringify({ type: 'runtime_authorizations', authorizations: [] }));
  assert.equal((await h.send(probe({ principal: { ...scoped, authorizationRevision: 2 } }))).error, 'authorization_revoked');
  const client = await h.send(probe({ principal: { ...h.principal, authorizationId: 'client-family', authorizationRevision: 4 } }));
  assert.equal(client.error, undefined, 'Runtime updates preserve existing client authorization families');
  const disabled = await h.send(inference({ principal: h.principal }));
  assert.equal(disabled.error, 'cli_disabled');
  assert.equal((await h.send(probe({ principal: { ...h.principal, assist: { sessionId: randomUUID(), localConsentRevision: 1 } } }))).error, 'assist_forbidden');
  const id = randomUUID();
  h.socket.send(JSON.stringify({ type: 'call', id, tool: 'get_file_info', args: { projectId: 'workspace', path: '.' }, principal: h.principal }));
  const legacy = await waitFor(() => h.frames.find(frame => frame.type === 'result' && frame.id === id));
  assert.equal(legacy.type === 'result' ? legacy.result.isError : true, undefined);
});

test('Runner does not recursively report probe failures or leak their process output', { timeout: 30000 }, async t => {
  const h = await runnerConnection(t), secret = 'PRIVATE_PROBE_OUTPUT=never-send';
  const response = await h.send(probe({ principal: h.principal, args: ['-e', `process.stdout.write(${JSON.stringify(secret)}); process.exitCode=7`] }));
  assert.equal(response.type === 'watch_probe_result' ? response.hash : '', fingerprint(secret, 7));
  const failedJob = await waitFor(() => h.agent.tools.processes.snapshot().find(job => job.state === 'failed'));
  assert.equal(h.agent.tools.processes.pendingFailureEvents().length, 0);
  assert.equal(h.frames.filter(frame => frame.type === 'runtime_event').length, 0);
  assert.ok(!JSON.stringify(h.frames).includes(secret));
  assert.ok(failedJob.finished);
  assert.equal(h.frames.filter(frame => frame.type === 'runtime_event').length, 0, 'Probe failures are returned to their caller, not admitted as recursive events');
});

test('Runner preserves strict old protocol-v2 Servers until runtime support is acknowledged', { timeout: 30000 }, async t => {
  const h = await runnerConnection(t), id = randomUUID();
  h.socket.send(JSON.stringify({ type: 'call', id, tool: 'run_command', args: { projectId: 'workspace', executable: process.execPath, args: ['-e', 'process.exitCode=2'], waitMs: 2000, timeoutMs: 10000 }, principal: h.principal }));
  await waitFor(() => h.frames.find(frame => frame.type === 'result' && frame.id === id));
  await waitFor(() => h.frames.find(frame => frame.type === 'job_update' && frame.job.state === 'failed'));
  assert.equal(h.frames.filter(frame => frame.type === 'runtime_event').length, 0);
});

test('Runner schedules a durable failure receipt after an asynchronous spawn error', { timeout: 15000 }, async t => {
  const h = await runnerConnection(t), id = randomUUID(), failed: JobView[] = [];
  // A missing working directory makes the real child emit error before close on every platform.
  t.mock.method(h.agent.tools.policy, 'resolve', async () => path.join(h.f.root, 'missing-cwd'));
  h.agent.tools.processes.on('change', job => { if (job.state === 'failed') failed.push(job); });
  h.socket.send(JSON.stringify({ type: 'runtime_authorizations', authorizations: [] }));
  h.socket.send(JSON.stringify({ type: 'call', id, tool: 'start_process', args: { projectId: 'workspace', executable: process.execPath, args: [] }, principal: h.principal }));
  await waitFor(() => h.frames.find(frame => frame.type === 'result' && frame.id === id));
  await waitFor(() => h.agent.tools.processes.pendingFailureEvents().length === 1);
  assert.ok(failed.some(job => !job.finished), 'The error notification precedes the completed failure receipt');
  const pending = h.agent.tools.processes.pendingFailureEvents()[0]!;
  const event = await waitFor(() => h.frames.find(frame => frame.type === 'runtime_event' && frame.eventId === pending.eventId), 2500);
  assert.equal(event.type === 'runtime_event' ? event.payload.jobId : '', pending.job.id);
  h.socket.send(JSON.stringify({ type: 'runtime_event_ack', eventId: pending.eventId, disposition: 'persisted' }));
  await waitFor(() => h.agent.tools.processes.pendingFailureEvents().length === 0);
});

for (const pruned of [false, true]) test(`pending failure metadata survives ${pruned ? 'previous history pruning' : 'history pruning'} and restart until acknowledgement`, { timeout: 30000 }, async t => {
  const f = await fixture(); f.config.maxJobHistory = 10;
  const job: JobView = { id: randomUUID(), owner: owner.id, projectId: 'workspace', executable: path.basename(process.execPath), revision: 4,
    started: Date.now() - 10000, finished: Date.now() - 9000, state: 'failed', exitCode: 8, outputBytes: 0, totalOutputBytes: 0, truncated: false,
    authorizationId: 'runtime:project', authorizationRevision: 2 };
  const eventId = randomUUID(), db = new DatabaseSync(path.join(f.stateDir, 'jobs.sqlite'));
  try {
    db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE failure_events (job_id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0)');
    db.prepare('INSERT INTO failure_events VALUES(?,?,?,0)').run(job.id, eventId, JSON.stringify(job));
    if (!pruned) db.prepare('INSERT INTO jobs VALUES(?,?)').run(job.id, JSON.stringify(job));
    for (let i = 1; i <= 3; i++) {
      const completed = { ...job, id: randomUUID(), started: job.started + i, state: 'exited', exitCode: 0 };
      db.prepare('INSERT INTO jobs VALUES(?,?)').run(completed.id, JSON.stringify(completed));
    }
  } finally { db.close(); }
  let tools = new Tools(f.config);
  t.after(async () => { await tools.close(); await f.cleanup(); });
  assert.deepEqual(tools.processes.snapshot().find(item => item.id === job.id), job, 'Pending receipts restore their job metadata for the next snapshot');
  const execute = async () => {
    const output = await tools.invoke('run_command', { projectId: 'workspace', executable: process.execPath, args: ['-e', ''], waitMs: 10000 }, { ...owner, devices: null });
    assert.ok(!output.isError, output.content[0]!.text);
  };
  await execute();
  assert.deepEqual(tools.processes.snapshot().find(item => item.id === job.id), job, 'Pruning retains unacknowledged failure metadata');
  await tools.close(); tools = new Tools(f.config);
  assert.deepEqual(tools.processes.pendingFailureEvents(), [{ eventId, job }]);
  assert.deepEqual(tools.processes.snapshot().find(item => item.id === job.id), job);
  tools.processes.acknowledgeFailure(eventId);
  await execute();
  assert.equal(tools.processes.snapshot().some(item => item.id === job.id), false, 'Acknowledgement releases the job for normal pruning');
  await tools.close(); tools = new Tools(f.config);
  assert.equal(tools.processes.pendingFailureEvents().length, 0, 'Acknowledged pruned metadata is not reconstructed');
});

test('failure events survive process-manager restart with a stable ID until an application acknowledgement', async t => {
  const f = await fixture(); let tools = new Tools(f.config);
  t.after(async () => { await tools.close(); await f.cleanup(); });
  const principal = { ...owner, devices: null };
  const reply = await tools.invoke('run_command', { projectId: 'workspace', executable: process.execPath, args: ['-e', 'process.exitCode=8'], waitMs: 2000 }, principal);
  assert.ok(!reply.isError, reply.content[0]!.text);
  await waitFor(() => tools.processes.pendingFailureEvents().length === 1);
  const original = tools.processes.pendingFailureEvents()[0]!;
  await tools.close(); tools = new Tools(f.config);
  assert.equal(tools.processes.pendingFailureEvents()[0]!.eventId, original.eventId);
  tools.processes.acknowledgeFailure(original.eventId);
  assert.equal(tools.processes.pendingFailureEvents().length, 0);
  await tools.close(); tools = new Tools(f.config);
  assert.equal(tools.processes.pendingFailureEvents().length, 0, 'acknowledged historical failures are not reconstructed');
});
