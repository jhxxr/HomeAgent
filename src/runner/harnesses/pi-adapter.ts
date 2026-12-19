import { HarnessProcess, deferred } from './harness-process.js';
import { toSpawnSpec } from './resolve-cli.js';
import { failureCategory, usageSnapshot } from './turn-usage.js';
import { boundedText, harnessEnvironment, harnessModel, record, sessionId, validateTurn, type HarnessTurnOptions, type HarnessTurnResult } from './types.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PI_PERMISSION_COMMAND = 'ha-read-permission-gate-v1';
const PI_WRITABLE_TOOLS = ['bash', 'edit', 'write'];

function piPermissionExtensionPath(): string {
  // Keep the extension beside the installed Runner, never under the project being worked on.
  const extensionFile = import.meta.url.endsWith('.ts') ? './pi-permission-extension.ts' : './pi-permission-extension.js';
  return fileURLToPath(new URL(extensionFile, import.meta.url));
}

function hasTrustedPermissionExtension(commands: unknown, extensionPath: string): boolean {
  if (!Array.isArray(commands)) return false;
  const expectedPath = path.resolve(extensionPath);
  const normalizePath = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return commands.some(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const command = value as Record<string, unknown>;
    if (command.name !== PI_PERMISSION_COMMAND || command.source !== 'extension' || !command.sourceInfo || typeof command.sourceInfo !== 'object' || Array.isArray(command.sourceInfo)) return false;
    const sourceInfo = command.sourceInfo as Record<string, unknown>;
    return typeof sourceInfo.path === 'string' && path.isAbsolute(sourceInfo.path) && normalizePath(sourceInfo.path) === normalizePath(expectedPath);
  });
}

export function piLaunch(options: HarnessTurnOptions) {
  validateTurn(options, 'pi');
  const args = [
    '--mode', 'rpc', '--tools', options.readOnly ? 'read' : ['read', ...PI_WRITABLE_TOOLS].join(','),
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp',
    '--no-context-files', '--no-approve',
    ...(options.nativeFullAccess === true ? [] : ['--extension', piPermissionExtensionPath()]),
    ...(options.model ? ['--model', options.model] : []),
    ...(options.thinking ? ['--thinking', options.thinking] : []),
    ...(options.vendorSessionId ? ['--session', options.vendorSessionId] : []),
    ...(!options.vendorSessionId ? ['--session-id', options.sessionId] : []),
  ];
  return { args, env: harnessEnvironment(options) };
}

/** Protected turns prove the trusted gate; native turns use Pi's built-in tools directly. */
export async function runPiTurn(options: HarnessTurnOptions): Promise<HarnessTurnResult> {
  const isAllowedTool = (name: unknown): name is string => typeof name === 'string'
    && (name === 'read' || (!options.readOnly && PI_WRITABLE_TOOLS.includes(name)));
  const allowlistError = options.readOnly ? 'Pi attempted a tool outside its read-only allowlist' : 'Pi attempted a tool outside its allowlist';
  const { args, env } = piLaunch(options);
  const processHandle = new HarnessProcess(toSpawnSpec(options.harnessInfo), args, options, env);
  const done = deferred<void>();
  let vendorId = options.vendorSessionId ?? '';
  let initialized = false;
  let finalText = '';
  let toolOutputs = '';
  let modelId: string | undefined;
  let success = false;
  let turns = 0;
  let modelError = false;
  let accountedTurns = 0, inputTokens = 0, outputTokens = 0, estimatedUsd: number | undefined = 0;
  const reportModel = (value: unknown) => {
    const detected = harnessModel(value);
    if (detected && detected !== modelId) { modelId = detected; options.onModel?.(detected); }
  };
  const init = (value: unknown) => {
    const id = sessionId(value);
    if (!path.isAbsolute(id)) throw new Error('Pi did not return an absolute resumable session file');
    if (vendorId && vendorId !== id) throw new Error('Pi resumed a different session file');
    vendorId = id;
    if (!initialized) { initialized = true; options.onInitSession(id); }
  };
  const assistantMessage = (value: unknown) => {
    const message = record(value);
    if (message.role !== 'assistant') return;
    reportModel(typeof message.model === 'string' ? { id: message.model, provider: message.provider } : message.model);
    if (message.stopReason === 'error' || message.stopReason === 'aborted') modelError = true;
    else modelError = false;
    if (!Array.isArray(message.content)) throw new Error('Invalid Pi assistant content');
    const text: string[] = [];
    for (const value of message.content) {
      const content = record(value);
      if (content.type === 'text') {
        if (typeof content.text !== 'string') throw new Error('Invalid Pi text block');
        text.push(content.text);
      }
      if (content.type === 'toolCall' && !isAllowedTool(content.name)) throw new Error(allowlistError);
    }
    finalText = boundedText(text.join('\n'));
  };
  const collectToolOutput = (message: Record<string, unknown>) => {
    if (!isAllowedTool(message.toolName) || !Array.isArray(message.content)) return;
    for (const value of message.content) {
      const content = record(value);
      if (content.type !== 'text') continue;
      if (typeof content.text === 'string') {
        const preview = Array.from(content.text.slice(0, 4000)).slice(0, 2000).join('');
        toolOutputs = boundedText(`${toolOutputs}\n\n[tool ${message.toolName}] ${preview}`);
      }
      break;
    }
  };
  processHandle.onMessage(message => {
    if (message.type === 'turn_start' && ++turns > options.maxTurns) {
      options.onFailureCategory?.('turn_limit');
      throw new Error('Pi exceeded the turn limit');
    }
    if (message.type === 'tool_execution_start') {
      if (!isAllowedTool(message.toolName)) throw new Error(allowlistError);
      options.onProgress(boundedText(`调用工具: ${message.toolName}`, 2048));
    } else if (message.type === 'tool_execution_end') {
      if (message.isError === true && isAllowedTool(message.toolName)) options.onProgress(`工具失败: ${message.toolName}`);
    } else if (message.type === 'message_update') {
      const event = record(message.assistantMessageEvent);
      if (event.type === 'text_delta') {
        if (typeof event.delta !== 'string') throw new Error('Invalid Pi text delta');
        finalText = boundedText(finalText + event.delta);
      }
    } else if (message.type === 'message_end') {
      const ended = record(message.message);
      if (ended.role === 'toolResult') collectToolOutput(ended);
      else assistantMessage(ended);
    } else if (message.type === 'turn_end') {
      const ended = record(message.message);
      assistantMessage(ended);
      // message_end and turn_end can contain the same assistant response.
      // Count only one final usage record per started turn.
      if (options.onUsage && ended.role === 'assistant' && turns === accountedTurns + 1) {
        const cost = (ended.usage as { cost?: { total?: unknown } } | undefined)?.cost?.total;
        const usage = usageSnapshot('pi', ended.usage, cost);
        if (usage) {
          inputTokens += usage.inputTokens; outputTokens += usage.outputTokens;
          estimatedUsd = estimatedUsd !== undefined && usage.estimatedUsd !== undefined ? estimatedUsd + usage.estimatedUsd : undefined;
          accountedTurns++;
        }
      }
      if (modelError) options.onFailureCategory?.(failureCategory(ended.errorMessage));
    } else if (message.type === 'agent_settled') {
      if (accountedTurns && accountedTurns === turns && Number.isSafeInteger(inputTokens + outputTokens)) {
        options.onUsage?.({ inputTokens, outputTokens, ...(Number.isFinite(estimatedUsd) ? { estimatedUsd } : {}) });
      }
      if (message.aborted === true || modelError) throw new Error('Pi turn failed or was aborted');
      processHandle.markComplete(); done.resolve();
    } else if (message.type === 'extension_ui_request') throw new Error('Pi requested extension UI despite the gated configuration');
    else if (message.type === 'error' || message.type === 'extension_error') throw new Error('Pi reported a turn error');
  });
  try {
    // No "ready" event exists in official RPC. Commands can be sent immediately.
    const state = await processHandle.request('pi', 'get_state');
    init(state.sessionFile);
    reportModel(state.model);
    if (options.nativeFullAccess !== true) {
      const commands = await processHandle.request('pi', 'get_commands');
      if (!hasTrustedPermissionExtension(commands.commands, piPermissionExtensionPath())) {
        throw new Error('Pi did not load the trusted HomeAgent read-permission extension');
      }
    }
    const accepted = await processHandle.request('pi', 'prompt', { message: options.prompt });
    if (accepted.disposition === 'handled') { processHandle.markComplete(); done.resolve(); }
    else if (accepted.disposition !== 'started') throw new Error('Pi did not start the requested prompt');
    // The prompt response and agent_end are acknowledgments, not completion.
    await processHandle.race(Promise.race([done.promise, processHandle.deferredSignal.promise]));
    success = true;
    return { vendorSessionId: vendorId, finalText: boundedText(finalText + toolOutputs), deferred: options.wasDeferredRef.deferred, ...(modelId ? { model: modelId } : {}) };
  } finally {
    await processHandle.close(success, options.wasDeferredRef.deferred, !success || options.wasDeferredRef.deferred ? { id: 'ha-abort', type: 'abort' } : undefined);
  }
}
