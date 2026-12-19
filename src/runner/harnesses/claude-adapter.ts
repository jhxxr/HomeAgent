import { HarnessProcess, deferred } from './harness-process.js';
import { toSpawnSpec } from './resolve-cli.js';
import { failureCategory, usageSnapshot } from './turn-usage.js';
import { BRIDGE_TOOL_NAMES, boundedText, harnessEnvironment, harnessModel, record, sessionId, validateTurn, type HarnessTurnOptions, type HarnessTurnResult } from './types.js';

/** Also used by the installed-CLI handshake check, which never sends a prompt. */
export function claudeLaunch(options: HarnessTurnOptions) {
  validateTurn(options, 'claude');
  const native = options.nativeFullAccess === true;
  const safeUser = options.claudeSafeUserSettings === true;
  if (safeUser && native) throw new Error('Safe user configuration cannot be used with native access');
  const env: NodeJS.ProcessEnv = { ...harnessEnvironment(options), CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' };
  if (safeUser) {
    // SDK stdio is the only control channel. No MCP credentials or Runner
    // secrets belong in a user-configured CLI process.
    for (const key of Object.keys(env)) if (/^(HA_|HOMEAGENT_)/i.test(key)) delete env[key];
  }
  const bridgeEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('HA_')));
  const allowed = safeUser ? [] : BRIDGE_TOOL_NAMES.map(name => `mcp__ha_bridge__${name}`);
  const builtins = options.readOnly ? ['Read'] : safeUser ? ['Read', 'Edit', 'Write'] : ['Read', 'Bash', 'Edit', 'Write'];
  const args = [
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--max-turns', String(options.maxTurns),
    ...(options.model ? ['--model', options.model] : []),
    '--permission-mode', native ? 'bypassPermissions' : 'manual',
    ...(safeUser ? ['--safe-mode', '--setting-sources', 'user'] : ['--setting-sources', '']),
    '--disable-slash-commands', '--no-chrome', '--settings', JSON.stringify({ disableAllHooks: true,
      ...(!native ? { permissions: {
        allow: allowed, ask: builtins,
        blockReadsOutsideWorkingDirectories: true,
        deny: ['Glob', 'Grep', ...(options.readOnly ? ['Bash', 'Edit', 'Write'] : safeUser ? ['Bash'] : [])],
      } } : {}),
    }),
    '--tools', builtins.join(','),
    ...(safeUser ? ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--permission-prompt-tool', 'stdio'] : [
      '--allowedTools', allowed.join(','), '--strict-mcp-config',
      '--mcp-config', JSON.stringify({ mcpServers: { ha_bridge: { command: process.execPath, args: options.bridgeArgs ?? [options.bridgeScriptPath], env: bridgeEnv } } }),
      ...(!native ? ['--permission-prompt-tool', 'mcp__ha_bridge__ha_permission_gate'] : []),
    ]),
    ...(options.vendorSessionId ? ['--resume', options.vendorSessionId] : []),
  ];
  return { args, env };
}

/** Claude's MCP permission-prompt-tool is independent of its stream control protocol. */
export async function runClaudeTurn(options: HarnessTurnOptions): Promise<HarnessTurnResult> {
  const { args, env } = claudeLaunch(options);
  const processHandle = new HarnessProcess(toSpawnSpec(options.harnessInfo), args, options, env);
  const done = deferred<void>();
  let vendorId = options.vendorSessionId ?? '';
  let initialized = false;
  let finalText = '';
  let modelId: string | undefined;
  let success = false;
  const reportModel = (value: unknown) => {
    const detected = harnessModel(value);
    if (detected && detected !== modelId) { modelId = detected; options.onModel?.(detected); }
  };
  const init = (value: unknown) => {
    const id = sessionId(value);
    if (vendorId && vendorId !== id) throw new Error('Claude resumed a different session');
    vendorId = id;
    if (!initialized) { initialized = true; options.onInitSession(id); }
  };
  processHandle.onMessage(message => {
    if (message.type === 'system' && message.subtype === 'init') { init(message.session_id); reportModel(message.model); return; }
    if (message.type === 'assistant') {
      const assistant = record(message.message);
      reportModel(assistant.model ?? message.model);
      if (!Array.isArray(assistant.content)) throw new Error('Invalid Claude assistant content');
      const text: string[] = [];
      for (const block of assistant.content) {
        const content = record(block);
        if (content.type === 'text') {
          if (typeof content.text !== 'string') throw new Error('Invalid Claude text block');
          text.push(content.text);
        }
        if (content.type === 'tool_use' && typeof content.name === 'string') options.onProgress(boundedText(`调用工具: ${content.name}`, 2048));
      }
      if (text.length) finalText = boundedText(text.join('\n'));
      return;
    }
    if (message.type === 'result') {
      if (message.session_id !== undefined) init(message.session_id);
      reportModel(message.model);
      const usage = usageSnapshot('claude', message.usage, message.total_cost_usd);
      if (usage) options.onUsage?.(usage);
      if (message.is_error === true || (message.subtype !== undefined && message.subtype !== 'success')) {
        const category = failureCategory(message.subtype, message.result, finalText);
        options.onFailureCategory?.(category);
        throw new Error(`Claude turn returned an error result (${category})`);
      }
      if (typeof message.result === 'string') finalText = boundedText(message.result);
      processHandle.markComplete(); done.resolve(); return;
    }
    // Some CLI versions still emit SDK control requests alongside MCP. Always
    // answer them explicitly rather than leaving an approval request suspended.
    if (message.type === 'control_request') {
      const requestId = sessionId(message.request_id);
      const request = record(message.request);
      if (request.subtype !== 'can_use_tool') {
        processHandle.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'Unsupported HomeAgent control request' } });
        return;
      }
      return (async () => {
        const tool = sessionId(request.tool_name);
        const input = record(request.input);
        const decision = options.nativeFullAccess === true || options.claudeSafeUserSettings && !['Read', 'Edit', 'Write'].includes(tool)
          || (options.readOnly && !['Read', ...BRIDGE_TOOL_NAMES.map(name => `mcp__ha_bridge__${name}`)].includes(tool))
          ? 'deny' : await processHandle.race(options.onApprovalGate(tool, input));
        if (!['allow', 'deny', 'defer'].includes(decision)) throw new Error('Invalid Claude approval decision');
        processHandle.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: decision === 'allow'
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: decision === 'defer' ? 'Deferred for human approval' : 'Denied by HomeAgent' } } });
        if (decision === 'defer') { options.wasDeferredRef.deferred = true; processHandle.deferredSignal.resolve(); }
      })();
    }
  });
  try {
    processHandle.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: options.prompt }] } });
    await processHandle.race(Promise.race([done.promise, processHandle.deferredSignal.promise]));
    sessionId(vendorId);
    success = true;
    return { vendorSessionId: vendorId, finalText, deferred: options.wasDeferredRef.deferred, ...(modelId ? { model: modelId } : {}) };
  } finally {
    await processHandle.close(success, options.wasDeferredRef.deferred, !success || options.wasDeferredRef.deferred
      ? { type: 'control_request', request_id: 'ha-interrupt', request: { subtype: 'interrupt' } } : undefined);
  }
}
