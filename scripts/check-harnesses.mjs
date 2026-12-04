import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveInstalledHarnesses, toSpawnSpec } from '../dist/runner/harnesses/resolve-cli.js';
import { HarnessProcess, deferred } from '../dist/runner/harnesses/harness-process.js';
import { claudeLaunch } from '../dist/runner/harnesses/claude-adapter.js';
import { codexLaunch } from '../dist/runner/harnesses/codex-adapter.js';
import { piLaunch } from '../dist/runner/harnesses/pi-adapter.js';
import { createLocalIpc } from '../dist/runner/harnesses/local-ipc.js';

// This intentionally sends no user prompt or turn/start: no model inference,
// credential export, outbound notifications or project modifications.
if (process.argv.includes('--help')) {
  console.log('Check installed Claude/Codex/Pi versions and their local protocol handshakes. Run npm run build first. No model prompts are sent.');
  process.exit(0);
}

const directory = await mkdtemp(path.join(tmpdir(), 'homeagent-cli-check-'));
const results = [];
try {
  const installed = await resolveInstalledHarnesses();
  for (const kind of ['claude', 'codex', 'pi']) {
    const info = installed.find(item => item.kind === kind);
    if (!info) { results.push({ kind, available: false }); continue; }
    const worktreePath = path.join(directory, kind);
    await mkdir(worktreePath);
    const eventId = randomUUID(), sessionId = randomUUID(), scopeKey = 'check:project';
    const bridge = await createLocalIpc({ eventId, sessionId, scopeKey, onAction: async () => ({ ok: true, decision: 'deny' }) });
    const options = {
      harnessInfo: info, worktreePath, bridgeScriptPath: fileURLToPath(new URL('../dist/runner/harnesses/ha-local-bridge.js', import.meta.url)),
      ipcPath: bridge.ipcPath, ipcToken: bridge.token, eventId, sessionId, scopeKey,
      prompt: 'Not sent', maxTurns: 1, readOnly: true, timeoutMs: 30000, rpcTimeoutMs: 15000, shutdownGraceMs: 3000,
      onInitSession() {}, onProgress() {}, onApprovalGate: async () => 'deny', wasDeferredRef: { deferred: false },
    };
    let transport;
    const result = { kind, available: true, version: info.version };
    try {
      const launch = kind === 'claude' ? claudeLaunch(options) : kind === 'codex' ? { args: [], env: { ...process.env } } : piLaunch(options);
      // Use private state so no sessions or CLI configuration are added to a
      // user's real account. CLI auth/model readiness is outside this check.
      if (kind === 'codex') {
        launch.env.CODEX_HOME = path.join(worktreePath, 'cli-state');
        await mkdir(launch.env.CODEX_HOME);
        // A map override must exclude unrelated user MCP servers, not merge them.
        await writeFile(path.join(launch.env.CODEX_HOME, 'config.toml'), '[mcp_servers.homeagent_check_unrelated]\ncommand="does-not-exist-homeagent-check"\n');
        Object.assign(launch, await codexLaunch(options, launch.env));
      } else if (kind === 'claude') {
        launch.env.CLAUDE_CONFIG_DIR = path.join(worktreePath, 'cli-state');
        await mkdir(launch.env.CLAUDE_CONFIG_DIR);
      } else {
        launch.env.PI_OFFLINE = '1';
        launch.env.PI_CODING_AGENT_DIR = path.join(worktreePath, 'cli-state');
        await mkdir(launch.env.PI_CODING_AGENT_DIR);
        launch.args.push('--session-dir', path.join(worktreePath, 'sessions'));
      }
      transport = new HarnessProcess(toSpawnSpec(info), launch.args, options, launch.env);
      if (kind === 'codex') {
        await transport.request('codex', 'initialize', {
          clientInfo: { name: 'homeagent_check', version: '2.0.0' },
          capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
        });
        transport.send({ method: 'initialized', params: {} });
        const started = await transport.request('codex', 'thread/start', {
          cwd: worktreePath, approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', ephemeral: false,
        });
        assert.equal(typeof started.thread?.id, 'string', 'Codex did not return a thread pointer');
        const inventory = await transport.request('codex', 'mcpServerStatus/list', { threadId: started.thread.id });
        result.mcpInventory = inventory.data?.map(server => ({ name: server.name, runtimeStatus: server.runtimeStatus }));
        const names = inventory.data?.filter(server => server.runtimeStatus !== 'disabled').map(server => server.name).sort();
        assert.deepEqual(names, ['ha_bridge'], 'Codex loaded MCP servers outside the bound bridge');
        result.threadCreated = true; result.bridgeDiscovered = true;
      } else if (kind === 'pi') {
        const state = await transport.request('pi', 'get_state');
        assert.equal(state.sessionId, sessionId, 'Pi did not bind the session ID');
        assert.equal(typeof state.sessionFile, 'string', 'Pi did not return a session pointer');
        assert.equal(state.isStreaming, false, 'Pi unexpectedly started inference');
        const inventory = await transport.request('pi', 'get_commands');
        const extensionPath = launch.args[launch.args.indexOf('--extension') + 1];
        const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
        assert.ok(Array.isArray(inventory.commands) && inventory.commands.some(command =>
          command?.name === 'ha-read-permission-gate-v1' && command.source === 'extension'
          && typeof command.sourceInfo?.path === 'string' && normalize(command.sourceInfo.path) === normalize(extensionPath)),
        'Pi did not load the Runner-owned read permission extension');
        result.sessionPointer = true;
        result.permissionExtensionLoaded = true;
      } else {
        const initialized = deferred();
        transport.onMessage(message => {
          if (message.type === 'control_response' && message.response?.request_id === 'homeagent-check') initialized.resolve(message.response);
        });
        transport.send({ type: 'control_request', request_id: 'homeagent-check', request: { subtype: 'initialize' } });
        const reply = await transport.race(initialized.promise);
        assert.equal(reply.subtype, 'success', 'Claude rejected SDK initialization');
        assert.notEqual(reply.response?.current_permission_mode, 'bypassPermissions', 'Claude bypassed permissions');
        result.sdkInitialized = true;
      }
      transport.markComplete();
      await transport.close(true, false);
      result.handshake = 'passed';
    } catch (error) {
      result.handshake = 'failed';
      result.error = error instanceof Error ? error.message : 'Local CLI check failed';
      await transport?.close(false, false).catch(() => {});
      process.exitCode = 1;
    } finally { await bridge.close(); }
    results.push(result);
  }
  console.log(JSON.stringify({ modelPromptsSent: 0, results, resume: 'Not exercised: durable vendor history requires a real turn.' }, null, 2));
} finally {
  assert.equal(path.dirname(directory), path.resolve(tmpdir()));
  assert.ok(path.basename(directory).startsWith('homeagent-cli-check-'));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
