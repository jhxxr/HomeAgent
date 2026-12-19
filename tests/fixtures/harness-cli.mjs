import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('mcp') && args.includes('list') && args.includes('--json')) {
  console.log(JSON.stringify(process.env.HA_EVENT_ID === 'mock:transport-inventory' ? [
    { name: 'stdio-extra', transport: { type: 'stdio', command: 'sensitive-command' } },
    { name: 'remote-extra', transport: { type: 'streamable_http', url: 'https://private.invalid' } },
  ] : [{ name: 'unrelated' }, { name: 'ha_bridge' }]));
} else if (args.includes('--version')) {
  switch (process.env.HA_FIXTURE_VERSION_MODE) {
    case 'hang': setInterval(() => {}, 1000); break;
    case 'oversize': process.stdout.write('v'.repeat(20000)); break;
    case 'failure': process.exitCode = 7; break;
    default: console.log('harness-fixture 1.2.3');
  }
} else {
  const engine = args.includes('app-server') ? 'codex' : args.includes('--mode') ? 'pi' : 'claude';
  const input = createInterface({ input: process.stdin });
  const requests = [];
  let settings = { scenario: process.env.HA_EVENT_ID?.replace(/^mock:/, '') || 'normal' };
  let exitCode = 0;
  let threadId = '';
  let initialized = false;
  let turnRequestId;
  let commandDecision;
  const turnId = 'codex-turn-1';
  const sessionFile = args.includes('--session') ? args[args.indexOf('--session') + 1] : join(process.cwd(), 'pi-fixture-session.jsonl');
  const selectedEnv = Object.fromEntries(['HA_RUNNER_IPC_PATH', 'HA_RUNNER_IPC_TOKEN', 'HA_EVENT_ID', 'HA_SESSION_ID', 'HA_SCOPE_KEY'].map(key => [key, process.env[key]]));
  function flagValue(flag) { return args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined; }
  function log() {
    if (settings.logPath) writeFileSync(settings.logPath, JSON.stringify({ args, env: selectedEnv, requests, pid: process.pid, resumeInterruptedTurn: process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN,
      ...(settings.scenario === 'pi-model-flag' ? { model: flagValue('--model'), thinking: flagValue('--thinking') } : {}),
    }));
  }
  function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
  function notify(method, params) { send({ method, params: { threadId, ...(method.startsWith('turn/') ? {} : { turnId }), ...params } }); }
  function rememberPrompt(prompt) {
    settings = { ...settings, ...JSON.parse(prompt) };
    log();
    if (settings.childPidPath) {
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
      writeFileSync(settings.childPidPath, String(grandchild.pid));
    }
  }
  function fault() {
    switch (settings.scenario) {
      case 'bad-json': process.stdout.write('{invalid json}\n'); return true;
      case 'oversize': process.stdout.write('x'.repeat(1024 * 1024 + 1)); return true;
      case 'exit': process.exit(9); return true;
      case 'hang': setInterval(() => {}, 1000); return true;
      case 'external-defer': return true;
      case 'nonzero-result': exitCode = 7; break;
    }
    return false;
  }
  function text() { return settings.scenario === 'large-final' ? '文'.repeat(25000) : 'fixture final ✓'; }
  function modelFields(stage) {
    if (settings.scenario === 'pi-model-flag') {
      const model = flagValue('--model');
      if (!model) return {};
      const slash = model.indexOf('/');
      const provider = slash < 0 ? undefined : model.slice(0, slash);
      const id = model.slice(slash + 1);
      return stage === 'init' ? { model: { provider, id } } : { provider, model: id };
    }
    if (settings.scenario !== 'model' && !(settings.scenario === 'model-message' && stage === 'message')) return {};
    return { model: engine === 'pi' && stage === 'init' ? { id: 'fixture-model', provider: 'pi' } : `${engine}/fixture-model` };
  }
  function claudeDone() {
    send({ type: 'assistant', message: { ...modelFields('message'), content: [{ type: 'text', text: 'intermediate text' }, { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
    const message = { type: 'result', ...modelFields('result'), subtype: settings.scenario === 'error-result' ? 'error_max_turns' : 'success', is_error: settings.scenario === 'error-result', session_id: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-session-1', result: text() };
    if (settings.scenario === 'usage') Object.assign(message, { total_cost_usd: 0.012, usage: { input_tokens: 7, cache_read_input_tokens: 15, cache_creation_input_tokens: 3, output_tokens: 5 } });
    if (settings.scenario === 'split-json') {
      const encoded = Buffer.from(JSON.stringify(message) + '\r\n');
      const split = encoded.indexOf(Buffer.from('✓')) + 1;
      process.stdout.write(encoded.subarray(0, split));
      setTimeout(() => process.stdout.write(encoded.subarray(split)), 10);
    } else send(message);
  }
  function codexDone() {
    let items = [];
    if (settings.scenario === 'usage') {
      for (const inputTokens of [10, 25]) notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens, cachedInputTokens: 5, outputTokens: 5 } } });
      notify('thread/tokenUsage/updated', { turnId: 'unrelated', tokenUsage: { total: { inputTokens: 888, outputTokens: 2 } } });
    }
    if (settings.scenario === 'result-only') {
      items = [
        { id: 'answer', type: 'agentMessage', text: text(), phase: 'final_answer' },
        { id: 'commentary', type: 'agentMessage', text: 'late commentary', phase: 'commentary' },
      ];
    } else if (settings.scenario === 'text-deltas') {
      notify('item/completed', { item: { id: 'commentary', type: 'agentMessage', text: 'intermediate commentary', phase: 'commentary' } });
      notify('item/agentMessage/delta', { itemId: 'answer', delta: 'fixture ' });
      notify('item/agentMessage/delta', { itemId: 'answer', delta: 'final ✓' });
    } else {
      notify('item/agentMessage/delta', { itemId: 'answer', delta: 'stream text' });
      notify('item/completed', { item: { id: 'answer', type: 'agentMessage', ...modelFields('message'), text: commandDecision === 'decline' ? 'denied' : text(), phase: 'final_answer' } });
    }
    notify('turn/completed', { turn: { id: turnId, ...modelFields('result'), items, status: settings.scenario === 'error-result' ? 'failed' : 'completed', error: settings.scenario === 'error-result' ? { message: 'fixture failure' } : null } });
  }
  function codexApproval(method, id, requestedItemId) {
    const file = method === 'item/fileChange/requestApproval';
    send({ id, method, params: file
      ? { threadId, turnId, itemId: requestedItemId ?? (id === 89 ? 'missing-file-item' : 'file-item-1'), reason: 'review file', grantRoot: settings.scenario === 'outside-grant-root' ? tmpdir() : process.cwd() }
      : { threadId, turnId, itemId: 'command-item-1', reason: 'review command', kind: 'command' } });
  }
  function codexApprovalSnapshots(includeFile = true) {
    const command = 'git push origin fixture-branch';
    notify('item/started', { item: {
      id: 'command-item-1', type: 'commandExecution', command, cwd: process.cwd(),
      commandActions: [
        { type: 'unknown', command },
        { type: 'search', command: 'rg TODO src/nested', query: 'TODO', path: settings.scenario === 'outside-command-action' ? '../../outside' : 'src/nested' },
      ],
    } });
    if (includeFile) {
      const changes = [
        { path: settings.scenario === 'outside-patch' ? '../../outside.ts' : 'src/nested/file.ts', kind: settings.scenario === 'optional-move-path' ? { type: 'update' } : { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
        { path: 'src/other.ts', kind: { type: 'add' }, diff: 'new file\n' },
      ];
      notify('item/started', { item: { id: 'file-item-1', type: 'fileChange', changes } });
      notify('item/fileChange/patchUpdated', { itemId: 'file-item-1', changes });
      if (settings.scenario === 'invalid-patch-update') notify('item/fileChange/patchUpdated', { itemId: 'file-item-1', changes: [{ path: 'src/unknown.ts' }] });
      if (settings.scenario === 'metadata-after-patch') notify('item/started', { item: { id: 'file-item-1', type: 'fileChange' } });
    }
  }
  function piDone(failed = false) {
    send({ type: 'turn_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'stream text' } });
    send({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'read-1' });
    const message = { role: 'assistant', ...modelFields('message'), content: [{ type: 'text', text: failed ? '' : text() }], stopReason: failed ? 'error' : 'stop', errorMessage: failed ? 'fixture provider error' : undefined };
    if (settings.scenario === 'usage') message.usage = { input: 10, cacheRead: 12, cacheWrite: 3, output: 5, cost: { total: 0.02 } };
    send({ type: 'message_end', message });
    if (['model', 'model-message', 'usage'].includes(settings.scenario)) send({ type: 'turn_end', message });
    send({ type: 'agent_end', messages: [], willRetry: false });
    if (settings.scenario !== 'pi-no-settle') setTimeout(() => send({ type: 'agent_settled', aborted: settings.scenario === 'pi-settled-aborted' }), 50);
  }
  async function piWritable() {
    const toolName = settings.toolName ?? 'bash', toolCallId = 'writable-1';
    const args = { command: 'echo hello' };
    const assistant = { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: args }], stopReason: 'toolUse' };
    send({ type: 'turn_start' });
    send({ type: 'message_end', message: assistant });
    send({ type: 'tool_execution_start', toolName, toolCallId, args });
    let blocked;
    const extensionPath = flagValue('--extension');
    if (extensionPath && (settings.scenario === 'pi-writable-denied' || settings.checkPermission)) {
      const { default: loadExtension } = await import(pathToFileURL(extensionPath).href);
      let onToolCall;
      loadExtension({ registerCommand() {}, on(_event, handler) { onToolCall = handler; } });
      blocked = await onToolCall({ toolName, input: args }, { cwd: process.cwd() });
    }
    const isError = blocked?.block === true;
    const result = { role: 'toolResult', toolName, toolCallId, isError, content: [
      { type: 'text', text: blocked?.reason ?? settings.toolOutput ?? 'fixture command output' },
      { type: 'text', text: 'extra block' },
    ] };
    send({ type: 'tool_execution_end', toolName, toolCallId, isError, result });
    send({ type: 'message_end', message: result });
    send({ type: 'turn_end', message: assistant, toolResults: [result] });
    send({ type: 'turn_start' });
    const answer = { role: 'assistant', content: [{ type: 'text', text: text() }], stopReason: 'stop' };
    send({ type: 'message_end', message: answer });
    send({ type: 'turn_end', message: answer, toolResults: [] });
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
  }
  input.on('line', raw => {
    const message = JSON.parse(raw);
    requests.push(message); log();
    if (engine === 'claude') {
      if (message.type === 'control_request') return;
      if (message.type === 'control_response') {
        if (message.response.response.behavior === 'allow' || settings.scenario === 'approval-deny') claudeDone();
        return;
      }
      rememberPrompt(message.message.content[0].text);
      send({ type: 'system', subtype: 'init', ...modelFields('init'), session_id: settings.scenario === 'wrong-session' ? 'unexpected-session' : args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-session-1' });
      if (fault()) return;
      if (settings.scenario.startsWith('approval')) {
        send({ type: 'control_request', request_id: 'permission-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'fixture command' } } });
      } else claudeDone();
    } else if (engine === 'codex') {
      if (message.method === 'initialize') {
        if (settings.scenario === 'initialize-hang') return;
        send(settings.scenario === 'initialize-error' ? { id: message.id, error: { code: -32000, message: 'fixture initialization error' } }
          : { id: message.id, result: { userAgent: 'fixture' }, ...(settings.scenario === 'initialize-ambiguous' ? { error: { code: -32000, message: 'ambiguous result' } } : {}) });
      } else if (message.method === 'initialized') {
        initialized = true;
      } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
        if (!initialized) { send({ id: message.id, error: { code: -32002, message: 'initialized notification required' } }); return; }
        threadId = settings.scenario === 'wrong-session' ? 'unexpected-thread' : message.params.threadId ?? 'codex-thread-1';
        const history = settings.scenario === 'large-history' ? 'old answer'.repeat(150000) : 'old answer must not leak';
        send({ id: message.id, result: { thread: { id: threadId, ...modelFields('init'), turns: message.params.excludeTurns ? [] : [{ id: 'historical', items: [{ type: 'agentMessage', text: history }] }] } } });
      } else if (message.method === 'turn/start') {
        rememberPrompt(message.params.input[0].text);
        turnRequestId = message.id;
        if (settings.scenario === 'rpc-error') { send({ id: message.id, error: { code: -32001, message: 'fixture turn error' } }); return; }
        if (settings.scenario !== 'approval-before-response') send({ id: message.id, result: { turn: { id: settings.scenario === 'wrong-turn-response' ? 'unexpected-turn' : turnId, ...modelFields('init'), items: [], status: 'inProgress' } } });
        notify('turn/started', { turn: { id: turnId, ...modelFields('init'), items: [], status: 'inProgress' } });
        if (fault()) return;
        if (settings.scenario === 'uncorrelated-rpc-error') send({ id: 'unexpected-request-id', error: { code: -32003, message: 'uncorrelated failure' } });
        if (settings.scenario === 'unknown-request') { send({ id: 'unknown', method: 'item/unknown/requestApproval', params: {} }); return; }
        if (settings.scenario === 'wrong-thread') { notify('turn/completed', { threadId: 'wrong', turn: { id: turnId, status: 'completed' } }); return; }
        if (settings.scenario === 'wrong-turn-completed') { notify('turn/completed', { turn: { id: 'unexpected-turn', items: [], status: 'completed' } }); return; }
        if (settings.scenario === 'wrong-turn-delta' || settings.scenario === 'missing-turn-id') {
          notify('item/agentMessage/delta', { turnId: settings.scenario === 'missing-turn-id' ? undefined : 'unexpected-turn', itemId: 'answer', delta: 'incorrect text' });
        }
        if (settings.scenario === 'max-turns') for (let i = 0; i < 4; i++) notify('item/started', { item: { id: `tool-${i}`, type: 'commandExecution' } });
        if (['approval', 'approval-deny', 'approval-before-response', 'missing-patch', 'mismatched-command', 'outside-patch', 'outside-grant-root', 'outside-command-action', 'optional-move-path', 'invalid-patch-update', 'metadata-after-patch'].includes(settings.scenario)) {
          codexApprovalSnapshots(settings.scenario !== 'missing-patch');
          if (settings.scenario === 'mismatched-command') send({ id: 77, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'command-item-1', command: 'unexpected command' } });
          else codexApproval('item/commandExecution/requestApproval', 77);
        } else if (settings.scenario === 'missing-command') codexApproval('item/commandExecution/requestApproval', 77);
        else if (settings.scenario === 'missing-file' || settings.scenario === 'stale-file-item') {
          if (settings.scenario === 'stale-file-item') {
            notify('item/started', { item: { id: 'file-item-1', type: 'fileChange', changes: [{ path: 'src/old.ts', kind: { type: 'update', move_path: null }, diff: '@@ old @@' }] } });
          }
          codexApproval('item/fileChange/requestApproval', settings.scenario === 'missing-file' ? 89 : 88, 'other-file-item');
        } else codexDone();
      } else if (message.id === 77) {
        commandDecision = message.result.decision;
        if (commandDecision === 'cancel') return;
        if (commandDecision === 'decline') { codexDone(); return; }
        codexApproval('item/fileChange/requestApproval', 88);
      } else if (message.id === 88 || message.id === 89) {
        if (message.result.decision === 'cancel') return;
        if (settings.scenario === 'approval-before-response') send({ id: turnRequestId, result: { turn: { id: turnId, status: 'inProgress' } } });
        codexDone();
      }
    } else {
      if (message.type === 'get_state') send({ type: 'response', id: message.id, command: 'get_state', success: true, data: {
        sessionFile: settings.scenario === 'pi-missing-session-file' ? undefined : settings.scenario === 'wrong-session' ? join(process.cwd(), 'unexpected-session.jsonl') : settings.scenario === 'pi-relative-session-file' ? 'relative-session.jsonl' : sessionFile,
        sessionId: 'pi-session-1', ...modelFields('init'),
      } });
      else if (message.type === 'get_commands') {
        const extensionPath = flagValue('--extension');
        const commands = !extensionPath || settings.scenario === 'pi-missing-extension' ? [] : [{
          name: 'ha-read-permission-gate-v1',
          source: settings.scenario === 'pi-untrusted-command' ? 'prompt' : 'extension',
          sourceInfo: settings.scenario === 'pi-missing-source' ? undefined : {
            path: settings.scenario === 'pi-wrong-extension' ? join(process.cwd(), 'untrusted-extension.ts') : settings.scenario === 'pi-relative-extension' ? 'src/runner/harnesses/pi-permission-extension.ts' : extensionPath,
            source: 'cli', scope: 'temporary', origin: 'top-level',
          },
        }];
        send({ type: 'response', id: message.id, command: 'get_commands', success: true, data: { commands } });
      }
      else if (message.type === 'prompt') {
        rememberPrompt(message.message);
        if (settings.scenario === 'rpc-error') { send({ type: 'response', id: message.id, command: 'prompt', success: false, error: 'fixture prompt error' }); return; }
        send({ type: 'response', id: message.id, command: 'prompt', success: true, data: { disposition: settings.scenario === 'pi-handled' ? 'handled' : 'started' } });
        if (fault() || settings.scenario === 'pi-handled') return;
        if (settings.scenario === 'pi-extension-error') { send({ type: 'extension_error', event: 'tool_call', error: 'fixture permission extension failure' }); piDone(); return; }
        if (settings.scenario === 'pi-unsafe') { send({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'unsafe' }); return; }
        if (settings.scenario === 'pi-writable-ok' || settings.scenario === 'pi-writable-denied') {
          void piWritable().catch(() => send({ type: 'extension_error', event: 'tool_call', error: 'fixture permission hook failed' }));
          return;
        }
        if (settings.scenario === 'pi-retry') {
          send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error' } });
          send({ type: 'agent_end', messages: [], willRetry: true });
          setTimeout(() => piDone(), 25);
        } else piDone(settings.scenario === 'error-result');
      }
    }
  });
  input.once('close', () => {
    log();
    if (settings.scenario !== 'hang' && settings.scenario !== 'initialize-hang') process.exit(exitCode);
  });
}
