#!/usr/bin/env node
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { bridgeActionSchema, type BridgeAction, type HarnessKind } from '../../shared/protocol-v2.js';

const MAX_STDIO_LINE_BYTES = 64 * 1024;
const MAX_IPC_RESPONSE_BYTES = 8 * 1024;
const IPC_TIMEOUT_MS = 70_000;
const CURRENT_PROTOCOL_VERSION = '2025-06-18';
const supportedProtocolVersions = new Set(['2024-11-05', '2025-03-26', CURRENT_PROTOCOL_VERSION]);

const envSchema = z.object({
  HA_RUNNER_IPC_PATH: z.string().min(1).max(512),
  HA_RUNNER_IPC_TOKEN: z.string().min(32).max(256),
  HA_EVENT_ID: z.string().uuid(),
  HA_SESSION_ID: z.string().uuid(),
  HA_SCOPE_KEY: z.string().min(1).max(4096).refine(value => !/[\0\r\n]/.test(value)),
}).strict();
const rpcIdSchema = z.union([z.string().max(256), z.number().finite()]);
const rpcRequestSchema = z.object({ jsonrpc: z.literal('2.0'), id: rpcIdSchema, method: z.string().min(1).max(256), params: z.record(z.string(), z.unknown()).optional() }).strict();
// Client request metadata is part of the bounded MCP envelope, never part
// of a tool argument, permission decision or authenticated Runner identity.
const toolCallParamsSchema = z.object({
  name: z.string().min(1).max(128), arguments: z.record(z.string(), z.unknown()).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
}).strict();
const followupArgsSchema = z.object({ delay_sec: z.number().int().min(15).max(86400), prompt: z.string().min(1).max(8192) }).strict();
const delegateArgsSchema = z.object({ target_harness: z.enum(['claude', 'codex', 'pi']), prompt: z.string().min(1).max(32768) }).strict();
const outboxArgsSchema = z.object({
  level: z.enum(['info', 'warn', 'critical']), title: z.string().min(1).max(512), body: z.string().min(1).max(16384),
  fingerprint: z.string().min(1).max(256).optional(),
}).strict();
const permissionArgsSchema = z.object({
  tool_name: z.string().min(1).max(256), input: z.record(z.string(), z.unknown()),
  // Claude may send its own per-attempt ID. It cannot replace a Runner binding.
  tool_use_id: z.string().min(1).max(256).regex(/^[^\0\r\n]+$/).optional(),
}).strict();
const localResponseSchema = z.object({ ok: z.boolean(), decision: z.enum(['allow', 'deny', 'defer']).optional(), message: z.string().max(4096).optional() }).strict();

interface BridgeEnvironment {
  HA_RUNNER_IPC_PATH: string;
  HA_RUNNER_IPC_TOKEN: string;
  HA_EVENT_ID: string;
  HA_SESSION_ID: string;
  HA_SCOPE_KEY: string;
}
interface RpcId { id: string | number | null }
type RpcOutput = (value: unknown) => void;

const tools = [
  {
    name: 'ha_set_followup',
    description: 'Wake the current session after a delay to re-check a long-running task.',
    inputSchema: { type: 'object', properties: { delay_sec: { type: 'integer', minimum: 15, maximum: 86400 }, prompt: { type: 'string', minLength: 1, maxLength: 8192 } }, required: ['delay_sec', 'prompt'], additionalProperties: false },
  },
  {
    name: 'ha_delegate_peer',
    description: 'For a workspace implementation, request a blocking read-only review of its completed snapshot by an installed engine. For an ordinary session, hand the worktree to another engine after this turn.',
    inputSchema: { type: 'object', properties: { target_harness: { type: 'string', enum: ['claude', 'codex', 'pi'] }, prompt: { type: 'string', minLength: 1, maxLength: 32768 } }, required: ['target_harness', 'prompt'], additionalProperties: false },
  },
  {
    name: 'ha_send_outbox',
    description: 'Send a useful result or important alert to the user.',
    inputSchema: { type: 'object', properties: { level: { type: 'string', enum: ['info', 'warn', 'critical'] }, title: { type: 'string', minLength: 1, maxLength: 512 }, body: { type: 'string', minLength: 1, maxLength: 16384 }, fingerprint: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['level', 'title', 'body'], additionalProperties: false },
  },
  {
    name: 'ha_permission_gate',
    description: 'Request a permission decision for a tool action.',
    inputSchema: { type: 'object', properties: { tool_name: { type: 'string', minLength: 1, maxLength: 256 }, input: { type: 'object', additionalProperties: true }, tool_use_id: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['tool_name', 'input'], additionalProperties: false },
  },
] as const;

function textResult(text: string, isError = false) { return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }; }
function writeResponse(output: RpcOutput, id: string | number | null, result: unknown) { output({ jsonrpc: '2.0', id, result }); }
function writeError(output: RpcOutput, id: string | number | null, code: number, message: string) {
  output({ jsonrpc: '2.0', id, error: { code, message } });
}

function callRunnerIpc(env: BridgeEnvironment, action: BridgeAction, signal?: AbortSignal): Promise<z.infer<typeof localResponseSchema>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Local bridge closed')); return; }
    const socket = connect(env.HA_RUNNER_IPC_PATH);
    let bytes = Buffer.alloc(0);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => finish(new Error('Local bridge closed'));
    const finish = (error?: Error, result?: z.infer<typeof localResponseSchema>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      bytes = Buffer.alloc(0);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    timer = setTimeout(() => finish(new Error('Local IPC timeout')), IPC_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('error', error => finish(error));
    socket.once('end', () => finish(new Error('Local IPC ended before a complete response')));
    socket.once('close', () => finish(new Error('Local IPC closed before a complete response')));
    socket.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes.byteLength + incoming.byteLength > MAX_IPC_RESPONSE_BYTES) { finish(new Error('Local IPC response exceeds transport limit')); return; }
      bytes = Buffer.concat([bytes, incoming]);
      const newline = bytes.indexOf(0x0a);
      if (newline < 0) return;
      if (newline !== bytes.byteLength - 1) { finish(new Error('Malformed local IPC response')); return; }
      try { finish(undefined, localResponseSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, newline))))); }
      catch { finish(new Error('Malformed local IPC response')); }
    });
    socket.once('connect', () => {
      const body = Buffer.from(`${JSON.stringify({
        token: env.HA_RUNNER_IPC_TOKEN,
        eventId: env.HA_EVENT_ID,
        sessionId: env.HA_SESSION_ID,
        scopeKey: env.HA_SCOPE_KEY,
        action,
      })}\n`);
      if (body.byteLength > MAX_STDIO_LINE_BYTES) { finish(new Error('Local IPC request exceeds transport limit')); return; }
      socket.write(body);
    });
  });
}

function badPermissionResult(message: string) {
  return textResult(JSON.stringify({ behavior: 'deny', message }));
}

async function callTool(env: BridgeEnvironment, name: string, rawArgs: Record<string, unknown> | undefined, signal?: AbortSignal) {
  const args = rawArgs ?? {};
  let action: BridgeAction;
  if (name === 'ha_set_followup') {
    const parsed = followupArgsSchema.safeParse(args);
    if (!parsed.success) return { kind: 'invalid-params' as const };
    action = bridgeActionSchema.parse({ kind: 'set_followup', delaySec: parsed.data.delay_sec, prompt: parsed.data.prompt });
  } else if (name === 'ha_delegate_peer') {
    const parsed = delegateArgsSchema.safeParse(args);
    if (!parsed.success) return { kind: 'invalid-params' as const };
    action = bridgeActionSchema.parse({ kind: 'delegate_peer', targetHarness: parsed.data.target_harness as HarnessKind, prompt: parsed.data.prompt });
  } else if (name === 'ha_send_outbox') {
    const parsed = outboxArgsSchema.safeParse(args);
    if (!parsed.success) return { kind: 'invalid-params' as const };
    action = bridgeActionSchema.parse({ kind: 'send_outbox', level: parsed.data.level, title: parsed.data.title, body: parsed.data.body, fingerprint: parsed.data.fingerprint });
  } else if (name === 'ha_permission_gate') {
    const parsed = permissionArgsSchema.safeParse(args);
    if (!parsed.success) return { kind: 'invalid-params' as const };
    action = bridgeActionSchema.parse({
      kind: 'ask_permission', toolName: parsed.data.tool_name, toolArgs: parsed.data.input,
      riskReason: `Permission requested for tool ${parsed.data.tool_name}`,
    });
    try {
      const decision = await callRunnerIpc(env, action, signal);
      if (decision.ok && decision.decision === 'allow') {
        return { kind: 'result' as const, result: textResult(JSON.stringify({ behavior: 'allow', updatedInput: parsed.data.input })) };
      }
      if (decision.decision === 'defer') {
        const detail = decision.message ? ` ${decision.message}` : '';
        return { kind: 'result' as const, result: badPermissionResult(`Action deferred for human approval. Stop this turn and wait for a follow-up.${detail}`) };
      }
      return { kind: 'result' as const, result: badPermissionResult(decision.message ?? 'Action denied by the permission gate.') };
    } catch {
      return { kind: 'result' as const, result: badPermissionResult('Permission could not be verified because the local runner bridge is unavailable.') };
    }
  } else return { kind: 'unknown-tool' as const };

  try {
    const result = await callRunnerIpc(env, action, signal);
    return { kind: 'result' as const, result: textResult(JSON.stringify(result), !result.ok) };
  } catch {
    return { kind: 'result' as const, result: textResult('The local runner bridge is unavailable.', true) };
  }
}

async function dispatch(raw: unknown, env: BridgeEnvironment, output: RpcOutput, signal?: AbortSignal) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    writeError(output, null, -32600, 'Invalid Request');
    return;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.method !== 'string') { writeError(output, null, -32600, 'Invalid Request'); return; }
  if (record.method.startsWith('notifications/')) return;
  const parsed = rpcRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const id = record.id !== undefined && rpcIdSchema.safeParse(record.id).success ? record.id as string | number : null;
    writeError(output, id, -32600, 'Invalid Request');
    return;
  }
  const { id, method, params } = parsed.data;
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' && supportedProtocolVersions.has(params.protocolVersion)
      ? params.protocolVersion : CURRENT_PROTOCOL_VERSION;
    writeResponse(output, id, {
      protocolVersion: requested,
      capabilities: { tools: {} },
      serverInfo: { name: 'ha_bridge', version: '2.0.0' },
    });
    return;
  }
  if (method === 'ping') { writeResponse(output, id, {}); return; }
  if (method === 'tools/list') { writeResponse(output, id, { tools }); return; }
  if (method === 'tools/call') {
    const parsedParams = toolCallParamsSchema.safeParse(params);
    if (!parsedParams.success) { writeError(output, id, -32602, 'Invalid tools/call parameters'); return; }
    const result = await callTool(env, parsedParams.data.name, parsedParams.data.arguments, signal);
    if (result.kind === 'invalid-params') { writeError(output, id, -32602, 'Tool arguments failed schema validation'); return; }
    if (result.kind === 'unknown-tool') { writeResponse(output, id, textResult(`Unknown tool: ${parsedParams.data.name}`, true)); return; }
    writeResponse(output, id, result.result);
    return;
  }
  writeError(output, id, -32601, 'Method not found');
}

/** Runs the MCP stdio endpoint. Kept exported so embedders can supply an explicit environment. */
export async function runHaLocalBridge(rawEnv: NodeJS.ProcessEnv = process.env) {
  const env = envSchema.parse({
    HA_RUNNER_IPC_PATH: rawEnv.HA_RUNNER_IPC_PATH,
    HA_RUNNER_IPC_TOKEN: rawEnv.HA_RUNNER_IPC_TOKEN,
    HA_EVENT_ID: rawEnv.HA_EVENT_ID,
    HA_SESSION_ID: rawEnv.HA_SESSION_ID,
    HA_SCOPE_KEY: rawEnv.HA_SCOPE_KEY,
  });
  const input = process.stdin;
  const controller = new AbortController();
  const disconnect = () => controller.abort(new Error('MCP transport closed'));
  input.once('close', disconnect);
  process.stdout.once('error', disconnect);
  const output: RpcOutput = value => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  let carry = Buffer.alloc(0);
  let discardingOversizedLine = false;
  const consumeLine = async (line: Buffer) => {
    let value: unknown;
    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(line).replace(/\r$/, '');
      if (!raw.trim()) return;
      value = JSON.parse(raw);
    }
    catch { writeError(output, null, -32700, 'Parse error'); return; }
    await dispatch(value, env, output, controller.signal);
    if (process.stdout.writableNeedDrain) await once(process.stdout, 'drain', { signal: controller.signal });
  };
  // Await each frame before reading more input: neither raw lines nor pending IPC
  // calls can accumulate in an unbounded promise queue during a hot approval.
  try {
    for await (const chunk of input) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < incoming.length) {
        const newline = incoming.indexOf(0x0a, offset);
        if (newline < 0) {
          if (!discardingOversizedLine) {
            if (carry.byteLength + incoming.length - offset <= MAX_STDIO_LINE_BYTES) {
              carry = Buffer.concat([carry, incoming.subarray(offset)]);
            } else {
              carry = Buffer.alloc(0);
              discardingOversizedLine = true;
              writeError(output, null, -32700, 'Parse error: input line exceeds limit');
            }
          }
          break;
        }
        const section = incoming.subarray(offset, newline);
        if (discardingOversizedLine) discardingOversizedLine = false;
        else {
          if (carry.byteLength + section.byteLength > MAX_STDIO_LINE_BYTES) {
            writeError(output, null, -32700, 'Parse error: input line exceeds limit');
          } else await consumeLine(Buffer.concat([carry, section]));
          carry = Buffer.alloc(0);
        }
        offset = newline + 1;
      }
      if (process.stdout.writableNeedDrain) await once(process.stdout, 'drain', { signal: controller.signal });
    }
    if (carry.length && !discardingOversizedLine) await consumeLine(carry);
  } finally {
    disconnect();
    input.off('close', disconnect);
    process.stdout.off('error', disconnect);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runHaLocalBridge().catch(error => {
    process.stderr.write(`ha-local-bridge: ${error instanceof Error ? error.message : 'invalid startup configuration'}\n`);
    process.exitCode = 1;
  });
}
