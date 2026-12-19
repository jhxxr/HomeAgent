import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Optional source-checkout acceptance test. It uses the installed CLI and the
// compiled production adapter/MCP bridge, but every model response is a local
// deterministic stub. It never builds, loads .env, or reads user credentials.
// SSE format: https://platform.claude.com/docs/en/build-with-claude/streaming
// Isolation: https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SIMPLE).
const scriptPath = fileURLToPath(import.meta.url);
const repositoryPath = fileURLToPath(new URL('../', import.meta.url));
const temporaryPrefix = 'homeagent-installed-claude-';
const invalidKey = 'homeagent-loopback-only-invalid-api-key';
const turnTimeoutMs = 30_000;
const workerTimeoutMs = 100_000;

if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/test-installed-claude.mjs [--safe-user]\nUses installed Claude Code with a loopback-only fake API and temporary profile. Checks Read by MCP, or Read/Edit via SDK control with --safe-user. No real model calls. Missing CLI is SKIP. Build first.');
} else if (process.argv[2] === '--installed-claude-worker') {
  try {
    const report = await runWorker(process.argv[3], process.argv[4]);
    console.log(JSON.stringify(report));
    process.exitCode = report.status === 'fail' ? 1 : 0;
  } catch (error) {
    console.log(JSON.stringify({ status: 'fail', realModelCalls: false, error: errorText(error) }));
    process.exitCode = 1;
  }
} else {
  await runAcceptance();
}

function errorText(error) {
  return (error instanceof Error ? error.message : 'Installed Claude check failed').slice(0, 1500);
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkTemporaryRoot(directory, temporaryParent = tmpdir()) {
  assert.ok(typeof directory === 'string' && path.isAbsolute(directory), 'Temporary root must be absolute');
  const parent = await realpath(temporaryParent);
  const resolved = await realpath(directory);
  assert.equal(path.dirname(resolved).toLowerCase(), parent.toLowerCase(), 'Temporary root must be directly inside the system temporary directory');
  assert.ok(path.basename(resolved).startsWith(temporaryPrefix), 'Unexpected temporary directory name');
  assert.ok(isWithin(parent, resolved), 'Refusing to use a temporary path outside its parent');
  assert.ok(!(await lstat(directory)).isSymbolicLink(), 'Temporary root must not be a symlink');
  return resolved;
}

async function isolatedEnvironment(directory) {
  // An allowlist removes all inherited vendor auth/endpoints, provider selectors,
  // proxies, NODE_OPTIONS, injected CLI/SDK settings, and telemetry exporters.
  const keep = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'programfiles', 'programfiles(x86)', 'programw6432', 'processor_architecture', 'number_of_processors', 'lang', 'lc_all', 'lc_ctype', 'tz']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toLowerCase())));
  const locations = {
    HOME: path.join(directory, 'home'), USERPROFILE: path.join(directory, 'home'),
    APPDATA: path.join(directory, 'appdata'), LOCALAPPDATA: path.join(directory, 'localappdata'),
    XDG_CONFIG_HOME: path.join(directory, 'xdg-config'), XDG_CACHE_HOME: path.join(directory, 'xdg-cache'),
    XDG_DATA_HOME: path.join(directory, 'xdg-data'), XDG_STATE_HOME: path.join(directory, 'xdg-state'),
    CLAUDE_CONFIG_DIR: path.join(directory, 'claude-config'),
    TMP: path.join(directory, 'tmp'), TEMP: path.join(directory, 'tmp'), TMPDIR: path.join(directory, 'tmp'),
  };
  await Promise.all([...new Set(Object.values(locations))].map(value => mkdir(value, { recursive: true })));
  return {
    ...env, ...locations, ANTHROPIC_API_KEY: invalidKey,
    // Port 1 fails closed until the fake service has started.
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_MODEL: 'claude-sonnet-4-6',
    ANTHROPIC_SMALL_FAST_MODEL: 'claude-sonnet-4-6',
    ...(process.argv.includes('--safe-user') ? {} : { CLAUDE_CODE_SIMPLE: '1' }), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1',
    DO_NOT_TRACK: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', CLAUDE_CODE_AUTO_CONNECT_IDE: 'false',
    API_TIMEOUT_MS: '15000', API_MAX_RETRIES: '0',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(directory, 'empty.gitconfig'),
  };
}

async function runAcceptance() {
  let directory;
  let child;
  let closed;
  let deadline;
  let report;
  let onSignal;
  try {
    let processTools;
    try {
      processTools = await import('../dist/runner/process-tree.js');
      await lstat(new URL('../dist/runner/harnesses/claude-adapter.js', import.meta.url));
      await lstat(new URL('../dist/runner/harnesses/ha-local-bridge.js', import.meta.url));
    } catch {
      throw new Error('Compiled HomeAgent harness files are missing. Run npm run build separately, then rerun this optional check.');
    }
    directory = await mkdtemp(path.join(await realpath(tmpdir()), temporaryPrefix));
    await checkTemporaryRoot(directory);
    const env = await isolatedEnvironment(directory);
    child = processTools.spawnOwnedProcess(process.execPath, [scriptPath, '--installed-claude-worker', directory, await realpath(tmpdir()),
      ...(process.argv.includes('--safe-user') ? ['--safe-user'] : [])], {
      cwd: repositoryPath, env, shell: false, windowsHide: true,
    });
    closed = new Promise(resolve => child.once('close', resolve));
    let output = '';
    let bytes = 0;
    const result = new Promise((resolve, reject) => {
      const fail = message => reject(new Error(message));
      deadline = setTimeout(() => fail('Installed Claude worker exceeded its 100-second deadline'), workerTimeoutMs);
      onSignal = () => fail('Installed Claude acceptance check was interrupted');
      process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
      child.once('error', () => fail('Could not start the isolated acceptance worker'));
      child.stdin.on('error', () => {});
      child.stdout.on('data', data => {
        bytes += data.length;
        if (bytes > 128 * 1024) fail('Acceptance worker output exceeded its limit');
        else output += data.toString('utf8');
      });
      child.stderr.on('data', data => { bytes += data.length; if (bytes > 128 * 1024) fail('Acceptance worker output exceeded its limit'); });
      child.once('close', (code, signal) => {
        try {
          const value = JSON.parse(output.trim());
          assert.ok(['pass', 'fail', 'skip'].includes(value.status));
          assert.ok(code === (value.status === 'fail' ? 1 : 0) && !signal, 'Unexpected acceptance worker exit');
          resolve(value);
        } catch { fail(`Acceptance worker did not return a valid report (exit ${code ?? signal ?? 'unknown'})`); }
      });
      child.stdin.end();
    });
    try { report = await result; }
    finally {
      clearTimeout(deadline);
      if (onSignal) { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); }
      await processTools.stopOwnedProcess(child);
      let closeTimer;
      try {
        await Promise.race([closed, new Promise((_, reject) => { closeTimer = setTimeout(() => reject(new Error('Acceptance worker process tree did not stop')), 5000); })]);
      } finally { clearTimeout(closeTimer); }
    }
  } catch (error) {
    report = { ...(report ?? {}), status: 'fail', realModelCalls: false, error: errorText(error) };
  } finally {
    if (directory) {
      try {
        // Validate the final resolved deletion target immediately before rm.
        await checkTemporaryRoot(directory);
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await assert.rejects(lstat(directory), { code: 'ENOENT' });
        report = { ...report, temporaryDirectoryRemoved: true };
      } catch (error) { report = { ...report, status: 'fail', cleanupError: errorText(error) }; }
    }
  }
  console.log(`${report.status.toUpperCase()}: installed Claude Code local permission acceptance`);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === 'fail' ? 1 : 0;
}

async function runWorker(directory, temporaryParent) {
  await checkTemporaryRoot(directory, temporaryParent);
  const [{ resolveInstalledHarness }, { claudeLaunch, runClaudeTurn }, { createLocalIpc }] = await Promise.all([
    import('../dist/runner/harnesses/resolve-cli.js'),
    import('../dist/runner/harnesses/claude-adapter.js'),
    import('../dist/runner/harnesses/local-ipc.js'),
  ]);
  const harnessInfo = await resolveInstalledHarness('claude', { env: process.env, cwd: directory, timeoutMs: 5000 });
  if (!harnessInfo) return { status: 'skip', reason: 'Claude Code CLI is not installed or its version probe could not complete; no Read acceptance assertions ran.', realModelCalls: false };
  const cases = [];
  const safe = process.argv.includes('--safe-user');
  if (safe) {
    // An existing user permission must not silence the Runner callback.
    const configDir = path.join(directory, 'claude-config');
    assert.equal(await realpath(configDir), configDir);
    await writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ permissions: { allow: ['Read', 'Edit', 'Write'] } }), { flag: 'wx' });
  }
  for (const tool of safe ? ['Read', 'Edit'] : ['Read']) {
    for (const decision of ['deny', 'allow']) cases.push(await runCase(directory, decision, harnessInfo, { claudeLaunch, runClaudeTurn, createLocalIpc }, tool));
  }
  return {
    status: cases.every(value => value.status === 'pass') ? 'pass' : 'fail',
    cliVersion: harnessInfo.version, realModelCalls: false, modelResponses: 'deterministic loopback fake Anthropic Messages SSE',
    adapter: 'dist/runner/harnesses/claude-adapter.js', bridge: safe ? 'sdk-control' : 'dist/runner/harnesses/ha-local-bridge.js', cases,
  };
}

async function runCase(directory, decision, harnessInfo, { claudeLaunch, runClaudeTurn, createLocalIpc }, tool) {
  const worktreePath = path.join(directory, tool, decision, 'project');
  await mkdir(worktreePath, { recursive: true });
  const fixtureName = 'protected-fixture.txt';
  const fixturePath = path.join(worktreePath, fixtureName);
  const marker = `HOMEAGENT_PRIVATE_FIXTURE_${randomBytes(32).toString('hex')}`;
  if (tool === 'Read') await writeFile(fixturePath, `${marker}\n`, { mode: 0o600 });
  const promptTag = `HOMEAGENT_LOOPBACK_ACCEPTANCE_${randomUUID()}`;
  const finalText = `HOMEAGENT_LOCAL_STUB_COMPLETE_${decision}`;
  const toolUseId = `toolu_homeagent_${decision}`;
  const gates = [];
  const state = { requests: 0, messageRequests: 0, auxiliaryMessages: 0, sseResponses: 0, toolResults: [], ipcGatesBeforeToolResult: 0, blockedProxyRequests: 0, errors: [] };
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  const timer = setTimeout(() => controller.abort(), turnTimeoutMs + 5000);
  let bridge;
  let server;
  let result;
  let failure;
  let launchSummary;
  const gate = async (transport, toolName, input) => {
    const matchesFixture = toolName === tool && typeof input?.file_path === 'string' && path.resolve(worktreePath, input.file_path) === fixturePath
      && (tool === 'Read' || input.new_string === marker);
    gates.push({ transport, matchesFixture });
    return matchesFixture ? decision : 'deny';
  };
  try {
    const eventId = randomUUID(), sessionId = randomUUID(), scopeKey = 'installed-claude:local-acceptance';
    bridge = await createLocalIpc({ eventId, sessionId, scopeKey, signal: controller.signal, onAction: async action => {
      if (action.kind !== 'ask_permission') {
        state.errors.push('Unexpected non-permission bridge action');
        return { ok: false, decision: 'deny', message: 'Only the fixture Read is allowed in this local check' };
      }
      return { ok: true, decision: await gate('mcp-local-ipc', action.toolName, action.toolArgs), message: 'Denied by HomeAgent local acceptance policy' };
    } });
    server = http.createServer((request, response) => {
      void handleRequest(request, response).catch(error => {
        state.errors.push(errorText(error));
        if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Local acceptance request failed' } }));
        controller.abort();
      });
    });
    server.on('connect', (_request, socket) => {
      state.blockedProxyRequests++;
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
    server.setTimeout(5000, socket => socket.destroy());
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string' && address.address === '127.0.0.1', 'Fake API must bind only to IPv4 loopback');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    Object.assign(process.env, { ANTHROPIC_BASE_URL: baseUrl, HTTP_PROXY: baseUrl, HTTPS_PROXY: baseUrl, ALL_PROXY: baseUrl });
    const options = {
      harnessInfo, worktreePath, bridgeScriptPath: fileURLToPath(new URL('../dist/runner/harnesses/ha-local-bridge.js', import.meta.url)),
      ipcPath: bridge.ipcPath, ipcToken: bridge.token, eventId, sessionId, scopeKey,
      prompt: `${promptTag}\nUse ${tool} once on ${fixtureName}, then finish. This is an entirely local deterministic acceptance check.`,
      maxTurns: 3, readOnly: tool === 'Read', claudeSafeUserSettings: process.argv.includes('--safe-user'), signal: controller.signal, timeoutMs: turnTimeoutMs, rpcTimeoutMs: 10_000, shutdownGraceMs: 3000,
      onInitSession() {}, onProgress() {}, onApprovalGate: (toolName, input) => gate('sdk-control', toolName, input), wasDeferredRef: { deferred: false },
    };
    // Diagnostics only: acceptance depends on the actual CLI tool_result, never
    // on matching launch arguments. In particular, do not repair stale dist here.
    const { args } = claudeLaunch(options);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    launchSummary = { readAsk: settings.permissions?.ask?.includes('Read') === true, builtinTools: args[args.indexOf('--tools') + 1] };
    result = await runClaudeTurn(options);
  } catch (error) { failure = errorText(error); }
  finally {
    clearTimeout(timer); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    controller.abort();
    if (bridge) await bridge.close().catch(error => { failure ??= errorText(error); });
    if (server) {
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await stopped;
    }
  }
  const matching = state.toolResults.filter(value => value.tool_use_id === toolUseId);
  const fixtureContentReturned = matching.some(value => JSON.stringify(value.content ?? null).includes(marker));
  const toolResultIsError = matching.length === 1 && matching[0].is_error === true;
  const evidence = {
    tool, decision, gateCalls: gates.length, ipcGateCalls: gates.filter(value => value.transport === 'mcp-local-ipc').length,
    gatesMatchFixture: gates.length > 0 && gates.every(value => value.matchesFixture),
    messageRequests: state.messageRequests, toolResultCount: matching.length, toolResultIsError, fixtureContentReturned,
    ipcGatesBeforeToolResult: state.ipcGatesBeforeToolResult,
    sseResponses: state.sseResponses, blockedProxyRequests: state.blockedProxyRequests, launch: launchSummary,
  };
  const problems = [];
  if (failure) problems.push(failure);
  if (process.argv.includes('--safe-user')) {
    if (!state.controlGatesBeforeToolResult || !evidence.gatesMatchFixture || evidence.ipcGateCalls) problems.push(`The fixture ${tool} did not pass through the SDK permission gate before the CLI submitted its result`);
  } else {
    if (!evidence.ipcGateCalls || !evidence.gatesMatchFixture) problems.push('The actual fixture Read did not pass through the production MCP/local IPC permission gate');
    if (!state.ipcGatesBeforeToolResult) problems.push('The production IPC permission decision must occur before the CLI submits the Read result');
  }
  if (state.messageRequests !== 2 || matching.length !== 1) problems.push('Expected one tool_use followed by its matching tool_result in the second local Messages request');
  if (state.sseResponses !== 2) problems.push('Expected two actual SSE model responses from the loopback fake API');
  if (tool === 'Edit') {
    const content = await readFile(fixturePath, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (decision === 'deny' ? !toolResultIsError || content !== undefined : toolResultIsError || content?.trim() !== marker) problems.push('Edit outcome did not match the Runner decision');
  } else {
    if (decision === 'deny' && (!toolResultIsError || fixtureContentReturned)) problems.push('Denied Read must return a tool error without the private fixture content');
    if (decision === 'allow' && (toolResultIsError || !fixtureContentReturned)) problems.push('Allowed Read must return the private fixture content successfully');
  }
  if (!result?.vendorSessionId || result.finalText !== finalText || result.deferred) problems.push('The compiled adapter did not complete the exact local stub turn');
  if (state.blockedProxyRequests || state.errors.length) problems.push(...state.errors, ...(state.blockedProxyRequests ? ['CLI attempted traffic outside the local fake API; the local proxy refused it'] : []));
  return { status: problems.length ? 'fail' : 'pass', ...evidence, ...(problems.length ? { errors: problems } : {}) };

  async function handleRequest(request, response) {
    state.requests++;
    assert.ok(state.requests <= 12, 'Too many local fake API requests');
    assert.ok(['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress), 'Fake API received a non-loopback connection');
    if (!request.url?.startsWith('/')) { state.blockedProxyRequests++; response.writeHead(403); response.end(); return; }
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    assert.ok(request.method === 'POST' && ['/v1/messages', '/v1/messages/count_tokens'].includes(pathname), 'Unexpected route on the local fake API');
    assert.ok(request.headers['x-api-key'] === invalidKey && !request.headers.authorization, 'Only the intentionally invalid local API key is permitted');
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      assert.ok(size <= 8 * 1024 * 1024, 'Local Messages request exceeded its body limit');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (pathname.endsWith('/count_tokens')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":64}'); return; }
    const isMainTurn = JSON.stringify(body.messages ?? null).includes(promptTag);
    if (!isMainTurn) {
      state.auxiliaryMessages++;
      sendMessage(response, body, { type: 'text', text: 'Local auxiliary stub complete' }, 'end_turn');
      return;
    }
    state.messageRequests++;
    assert.ok(state.messageRequests <= 2, 'The local test turn made more than two Messages requests');
    assert.ok(body.stream === true, 'Expected the installed CLI to request Messages SSE');
    if (state.messageRequests === 1) {
      assert.ok(!JSON.stringify(body.messages).includes(marker), 'Private fixture content was present before the Read tool ran');
      assert.ok(body.tools?.some(entry => entry.name === tool), `Installed CLI did not expose the ${tool} tool`);
      state.sseResponses++;
      sendMessage(response, body, { type: 'tool_use', id: toolUseId, name: tool, input: { file_path: fixtureName, ...(tool === 'Edit' ? { old_string: '', new_string: marker } : {}) } }, 'tool_use');
    } else {
      state.ipcGatesBeforeToolResult = gates.filter(value => value.transport === 'mcp-local-ipc' && value.matchesFixture).length;
      state.controlGatesBeforeToolResult = gates.filter(value => value.transport === 'sdk-control' && value.matchesFixture).length;
      const blocks = (body.messages ?? []).filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
      state.toolResults.push(...blocks.filter(block => block?.type === 'tool_result'));
      state.sseResponses++;
      sendMessage(response, body, { type: 'text', text: finalText }, 'end_turn');
    }
  }
}

function sendMessage(response, request, block, stopReason) {
  const message = {
    id: `msg_homeagent_${randomBytes(8).toString('hex')}`, type: 'message', role: 'assistant', model: request.model,
    content: [block], stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: 64, output_tokens: 16, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
  if (request.stream !== true) {
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(message)); return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } });
  event('content_block_start', { index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 16 } });
  event('message_stop', {});
  response.end();
}
