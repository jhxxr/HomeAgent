import { StringDecoder } from 'node:string_decoder';
import type {
  DriverRequest, DriverResponse, LlmDriver, RuntimeConfig, RuntimeMessage, RuntimeTool, ToolCall,
} from './types.js';

// Reject oversized actions rather than silently changing executable arguments.
const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_CALLS = 64;
const MAX_MESSAGES = 4096;
const MAX_TOOLS = 128;
const MAX_OUTPUT_TOKENS = 4096;

/** Also suitable for Claude CLI's --json-schema; native CLI tools must be disabled. */
export const CLI_RESPONSE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['content', 'toolCalls', 'usage'],
  properties: {
    content: { type: 'string', maxLength: MAX_TEXT_BYTES },
    toolCalls: {
      type: 'array', maxItems: MAX_CALLS,
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'name', 'args'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,200}$' },
          name: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
          args: { type: 'object', additionalProperties: true },
        },
      },
    },
    usage: {
      type: 'object', additionalProperties: false, required: ['inputTokens', 'outputTokens'],
      properties: {
        inputTokens: { type: 'integer', minimum: 0 },
        outputTokens: { type: 'integer', minimum: 0 },
      },
    },
  },
} as const;

class DriverError extends Error {
  constructor(message: string, name = 'Error') { super(message); this.name = name; }
}

function invalid(where: 'request' | 'response'): never {
  throw new DriverError(`Invalid or oversized model ${where}`);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, limit: number, where: 'request' | 'response'): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit) invalid(where);
  return value;
}

function jsonObject(value: unknown, limit: number, where: 'request' | 'response'): Record<string, unknown> {
  if (!record(value)) invalid(where);
  let nodes = 0;
  const seen = new Set<object>();
  function visit(item: unknown, depth: number): void {
    if (++nodes > 20_000 || depth > 32) invalid(where);
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (!item || typeof item !== 'object' || seen.has(item)) invalid(where);
    const proto: unknown = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) invalid(where);
    seen.add(item);
    for (const child of Object.values(item)) visit(child, depth + 1);
    seen.delete(item);
  }
  try {
    visit(value, 0);
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > limit) invalid(where);
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch { invalid(where); }
}

function toolCall(value: unknown, where: 'request' | 'response'): ToolCall {
  if (!record(value) || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.id)
    || typeof value.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.name)) invalid(where);
  return { id: value.id, name: value.name, args: jsonObject(value.args, MAX_ARGUMENT_BYTES, where) };
}

function calls(value: unknown, where: 'request' | 'response'): ToolCall[] {
  if (!Array.isArray(value) || value.length > MAX_CALLS) invalid(where);
  const result = value.map(item => toolCall(item, where));
  if (new Set(result.map(item => item.id)).size !== result.length) invalid(where);
  return result;
}

function utf8Prefix(value: string, limit: number): string {
  return new StringDecoder('utf8').write(Buffer.from(value).subarray(0, limit));
}

function boundedResult(value: unknown): string {
  if (typeof value !== 'string') invalid('request');
  if (Buffer.byteLength(value) <= MAX_RESULT_BYTES) return value;
  const suffix = '\n[Tool result truncated by HomeAgent; request a smaller range for details.]';
  return utf8Prefix(value, MAX_RESULT_BYTES - Buffer.byteLength(suffix)) + suffix;
}

/** Validate the whole transcript, including every parallel call/result batch, before I/O. */
function prepareRequest(request: DriverRequest): DriverRequest {
  if (!request || !Array.isArray(request.messages) || !request.messages.length
    || request.messages.length > MAX_MESSAGES || !Array.isArray(request.tools)
    || request.tools.length > MAX_TOOLS) invalid('request');
  const pending = new Set<string>();
  const used = new Set<string>();
  const messages: RuntimeMessage[] = [];
  for (const message of request.messages) {
    if (!record(message) || !['user', 'assistant', 'tool'].includes(message.role as string)) invalid('request');
    if (message.role === 'tool') {
      if (typeof message.toolCallId !== 'string' || !pending.delete(message.toolCallId)
        || message.toolCalls !== undefined) invalid('request');
      messages.push({ role: 'tool', content: boundedResult(message.content), toolCallId: message.toolCallId });
      continue;
    }
    if (pending.size || message.toolCallId !== undefined || (message.role !== 'assistant' && message.toolCalls !== undefined)) invalid('request');
    const normalized: RuntimeMessage = {
      role: message.role as 'user' | 'assistant', content: text(message.content, MAX_TEXT_BYTES, 'request'),
    };
    if (message.toolCalls !== undefined) {
      normalized.toolCalls = calls(message.toolCalls, 'request');
      for (const call of normalized.toolCalls) {
        if (used.has(call.id)) invalid('request');
        used.add(call.id); pending.add(call.id);
      }
    }
    messages.push(normalized);
  }
  if (pending.size || messages[0]?.role !== 'user') invalid('request');
  const tools: RuntimeTool[] = request.tools.map(tool => {
    if (!record(tool) || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) invalid('request');
    return {
      name: tool.name, description: text(tool.description, 8192, 'request'),
      inputSchema: jsonObject(tool.inputSchema, MAX_ARGUMENT_BYTES, 'request'),
    };
  });
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) invalid('request');
  const prepared: DriverRequest = {
    system: text(request.system, MAX_TEXT_BYTES, 'request'), messages, tools,
    signal: request.signal, scopeKey: request.scopeKey, sessionId: request.sessionId,
  };
  if (Buffer.byteLength(JSON.stringify({ system: prepared.system, messages, tools })) > MAX_WIRE_BYTES) invalid('request');
  return prepared;
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid('response');
  return value;
}

function usage(input: unknown, output: unknown, ...extraInput: unknown[]): DriverResponse['usage'] {
  const total = tokenCount(input) + extraInput.reduce<number>((sum, part) => sum + tokenCount(part ?? 0), 0);
  return { inputTokens: tokenCount(total), outputTokens: tokenCount(output) };
}

function validateNeutral(value: unknown): DriverResponse {
  if (!record(value) || !record(value.usage)) invalid('response');
  return {
    content: text(value.content, MAX_TEXT_BYTES, 'response'), toolCalls: calls(value.toolCalls, 'response'),
    usage: usage(value.usage.inputTokens, value.usage.outputTokens),
  };
}

/** Build a reasoning-only prompt; all described tool calls are executed by the Server. */
export function formatCliRequest(request: DriverRequest): string {
  const prepared = prepareRequest(request);
  return [
    'You are the inference engine for HomeAgent. Do not execute commands, access files, use native tools, or perform external actions.',
    'The Server owns all tools, permissions, and human approvals. To request an action, return it in toolCalls; never perform it yourself.',
    'Use only the tools described below. Give every new call a unique id. Return only one JSON object, without Markdown or commentary.',
    'The object must match this JSON schema. usage contains nonnegative token counts (use 0 if unavailable).',
    JSON.stringify(CLI_RESPONSE_SCHEMA),
    'The following JSON is the complete system instruction, conversation, and tool catalogue for this inference request:',
    JSON.stringify({ system: prepared.system, messages: prepared.messages, tools: prepared.tools }),
  ].join('\n\n');
}

/** Accept neutral output or Claude CLI's JSON/structured_output envelope. Never includes raw output in errors. */
export function parseCliResponse(value: unknown): DriverResponse {
  return parseCliValue(value, 0);
}

function parseCliValue(value: unknown, depth: number): DriverResponse {
  try {
    if (depth > 4) invalid('response');
    if (typeof value === 'string') {
      if (Buffer.byteLength(value) > MAX_WIRE_BYTES) invalid('response');
      value = JSON.parse(value) as unknown;
    }
    if (record(value) && ('structured_output' in value || 'result' in value)) {
      if (value.is_error === true || (typeof value.subtype === 'string' && value.subtype !== 'success')) invalid('response');
      const envelope = value;
      const inner: unknown = envelope.structured_output ?? envelope.result;
      const result = parseCliValue(inner, depth + 1);
      // CLI transport counts are authoritative when present; model-supplied counts are a fallback.
      if (record(envelope.usage)) {
        result.usage = usage(envelope.usage.input_tokens, envelope.usage.output_tokens,
          envelope.usage.cache_creation_input_tokens, envelope.usage.cache_read_input_tokens);
      }
      return result;
    }
    return validateNeutral(value);
  } catch { invalid('response'); }
}

function anthropicMessages(messages: RuntimeMessage[]): Array<Record<string, unknown>> {
  const result: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
  for (const message of messages) {
    const role = message.role === 'tool' ? 'user' : message.role;
    const content: Array<Record<string, unknown>> = [];
    if (message.role === 'tool') content.push({ type: 'tool_result', tool_use_id: message.toolCallId, content: message.content });
    else {
      if (message.content) content.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      if (!content.length) content.push({ type: 'text', text: '(empty message)' });
    }
    const previous = result.at(-1);
    if (previous?.role === role) {
      // Anthropic requires all tool_result blocks before any following user text.
      previous.content.push(...content);
    } else result.push({ role, content });
  }
  return result;
}

function anthropicBody(config: RuntimeConfig, request: DriverRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model, max_tokens: MAX_OUTPUT_TOKENS,
    system: request.system ? [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }] : [],
    messages: anthropicMessages(request.messages),
  };
  if (request.tools.length) {
    body.tools = request.tools.map((tool, index) => ({
      name: tool.name, description: tool.description, input_schema: tool.inputSchema,
      ...(index === request.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  return body;
}

function openaiBody(config: RuntimeConfig, request: DriverRequest): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = request.system ? [{ role: 'system', content: request.system }] : [];
  for (const message of request.messages) {
    if (message.role === 'tool') messages.push({ role: 'tool', content: message.content, tool_call_id: message.toolCallId });
    else messages.push({
      role: message.role, content: message.content || (message.toolCalls?.length ? null : ''),
      ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
      })) } : {}),
    });
  }
  // Current OpenAI reasoning models require max_completion_tokens. Legacy-compatible endpoints use max_tokens.
  const outputLimit = /^(?:o[1-9](?:[-.]|$)|gpt-[5-9](?:[-.]|$))/i.test(config.model)
    ? { max_completion_tokens: MAX_OUTPUT_TOKENS } : { max_tokens: MAX_OUTPUT_TOKENS };
  return {
    model: config.model, ...outputLimit, messages,
    ...(request.tools.length ? { tools: request.tools.map(tool => ({ type: 'function', function: {
      name: tool.name, description: tool.description, parameters: tool.inputSchema,
    } })) } : {}),
  };
}

function parseAnthropic(value: unknown): DriverResponse {
  if (!record(value) || value.role !== 'assistant' || !Array.isArray(value.content)
    || value.content.length > 256 || !record(value.usage)) invalid('response');
  if (!['end_turn', 'tool_use', 'stop_sequence', 'refusal'].includes(value.stop_reason as string)) invalid('response');
  const parts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of value.content) {
    if (!record(block)) invalid('response');
    if (block.type === 'text') parts.push(text(block.text, MAX_TEXT_BYTES, 'response'));
    else if (block.type === 'tool_use') toolCalls.push(toolCall({ id: block.id, name: block.name, args: block.input }, 'response'));
    else invalid('response'); // Unsupported signed/thinking/server-tool blocks cannot be faithfully replayed.
  }
  if ((toolCalls.length > 0) !== (value.stop_reason === 'tool_use')) invalid('response');
  return validateNeutral({ content: parts.join('\n'), toolCalls,
    usage: usage(value.usage.input_tokens, value.usage.output_tokens,
      value.usage.cache_creation_input_tokens, value.usage.cache_read_input_tokens) });
}

function parseOpenai(value: unknown): DriverResponse {
  if (!record(value) || !Array.isArray(value.choices) || value.choices.length !== 1 || !record(value.usage)) invalid('response');
  const choice: unknown = value.choices[0];
  if (!record(choice) || !record(choice.message) || choice.message.role !== 'assistant'
    || !['stop', 'tool_calls'].includes(choice.finish_reason as string)) invalid('response');
  const message = choice.message;
  if (message.content !== null && message.content !== undefined && typeof message.content !== 'string') invalid('response');
  if (message.refusal !== null && message.refusal !== undefined && typeof message.refusal !== 'string') invalid('response');
  if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) invalid('response');
  const rawCalls = (message.tool_calls ?? []) as unknown[];
  if (rawCalls.length > MAX_CALLS) invalid('response');
  const toolCalls = rawCalls.map(raw => {
    if (!record(raw) || raw.type !== 'function' || !record(raw.function)) invalid('response');
    const args = text(raw.function.arguments, MAX_ARGUMENT_BYTES, 'response');
    let parsed: unknown;
    try { parsed = JSON.parse(args) as unknown; } catch { invalid('response'); }
    return toolCall({ id: raw.id, name: raw.function.name, args: parsed }, 'response');
  });
  if ((toolCalls.length > 0) !== (choice.finish_reason === 'tool_calls')) invalid('response');
  return validateNeutral({ content: message.content ?? message.refusal ?? '', toolCalls,
    usage: usage(value.usage.prompt_tokens, value.usage.completion_tokens) });
}

/** A host/proxy root gains /v1; explicit /vN roots and complete endpoint URLs are accepted. */
function endpoint(config: RuntimeConfig): string {
  let url: URL;
  try { url = new URL(config.baseUrl ?? (config.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com')); }
  catch { throw new DriverError('Invalid model endpoint configuration'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new DriverError('Invalid model endpoint configuration');
  }
  const suffix = config.provider === 'anthropic' ? '/messages' : '/chat/completions';
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith(suffix)) {
    if (!/\/v\d+(?:beta)?$/.test(pathname)) pathname += '/v1';
    pathname += suffix;
  }
  url.pathname = pathname;
  return url.href;
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const advertised = response.headers.get('content-length');
  if (advertised && (!/^\d+$/.test(advertised) || Number(advertised) > MAX_WIRE_BYTES)) {
    await response.body?.cancel().catch(() => {}); invalid('response');
  }
  if (!response.body) invalid('response');
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw new DriverError('Model request aborted', 'AbortError');
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_WIRE_BYTES) { await reader.cancel().catch(() => {}); invalid('response'); }
      chunks.push(chunk.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } catch { invalid('response'); }
  finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}

async function withDeadline<T>(signal: AbortSignal | undefined, timeout: number, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new DriverError('Model request aborted', 'AbortError');
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new DriverError('Invalid model timeout configuration');
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  let rejectAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new DriverError(timedOut ? 'Model request timed out' : 'Model request aborted', timedOut ? 'TimeoutError' : 'AbortError'));
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new DriverError('Model request aborted', 'AbortError');
      return action(controller.signal);
    }), cancelled]);
  } catch (error) {
    if (error instanceof DriverError) throw error;
    throw new DriverError('Model request failed');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
  }
}

export function createLlmDriver(config: RuntimeConfig, options: {
  cli?: (request: DriverRequest) => Promise<DriverResponse>; fetch?: typeof fetch;
} = {}): LlmDriver {
  return {
    async generate(request) {
      if (!config.enabled || config.provider === 'disabled') throw new DriverError('Model driver is disabled');
      return withDeadline(request.signal, config.limits.runTimeoutMs, async signal => {
        const prepared = prepareRequest({ ...request, signal });
        let result: DriverResponse;
        if (config.provider === 'cli') {
          if (!options.cli) throw new DriverError('Model CLI bridge is unavailable');
          result = parseCliResponse(await options.cli(prepared));
        } else {
          const localOpenAI = config.provider === 'openai' && config.baseUrl !== undefined && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.baseUrl).hostname);
          if (!['anthropic', 'openai'].includes(config.provider) || !config.apiKey?.trim() && !localOpenAI || !config.model?.trim()) {
            throw new DriverError('Model provider configuration is incomplete');
          }
          const target = endpoint(config);
          const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
          if (config.provider === 'anthropic') {
            headers['x-api-key'] = config.apiKey!;
            // Pin the widely supported Messages contract; no beta header is needed for prompt caching.
            headers['anthropic-version'] = '2023-06-01';
          } else if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
          const body = config.provider === 'anthropic' ? anthropicBody(config, prepared) : openaiBody(config, prepared);
          const serialized = JSON.stringify(body);
          if (Buffer.byteLength(serialized) > MAX_WIRE_BYTES) invalid('request');
          const response = await (options.fetch ?? globalThis.fetch)(target, {
            method: 'POST', headers, body: serialized, signal, redirect: 'error',
          });
          if (!response.ok || response.redirected) {
            await response.body?.cancel().catch(() => {});
            throw new DriverError(`Model HTTP request failed (status ${Number.isInteger(response.status) ? response.status : 0})`);
          }
          const value = await readJson(response, signal);
          result = config.provider === 'anthropic' ? parseAnthropic(value) : parseOpenai(value);
        }
        const names = new Set(prepared.tools.map(tool => tool.name));
        const used = new Set(prepared.messages.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
        if (result.toolCalls.some(call => !names.has(call.name) || used.has(call.id))) invalid('response');
        return result;
      });
    },
  };
}
