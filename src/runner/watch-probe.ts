import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError, projectGranted, result, watchProbeSchema, type Principal, type ToolResult, type WatchProbeMessage } from '../shared/protocol.js';
import { toolSchemas, toolVisible } from '../shared/tools.js';
import type { Tools } from './tools.js';

export const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
export const MAX_PROBE_TIMEOUT_MS = 10000;
export interface BackgroundInvoker {
  invoke(name: string, args: Record<string, unknown>, principal: Principal, signal?: AbortSignal): Promise<ToolResult>;
}

const safeErrors = new Set([
  'assist_forbidden', 'forbidden', 'tool_forbidden', 'permissions_updating', 'permissions_expired',
  'authorization_revoked', 'stale_authorization', 'unknown_project', 'read_only', 'command_denied',
  'path_escape', 'private_state', 'invalid_path', 'denied_path', 'symlink', 'hardlink', 'special_file',
  'root_changed', 'invalid_command', 'process_limit', 'cancelled', 'timeout', 'output_limit',
  'invalid_process_result', 'cleanup_failed', 'probe_failed', 'cli_disabled', 'cli_executable_mismatch',
  'cli_alias_forbidden', 'cli_session_forbidden', 'cli_session_limit', 'cli_failed', 'cli_invalid_output',
]);
/** Never include exceptions or subprocess diagnostics in a background response. */
export function backgroundErrorCode(error: unknown): string {
  return error instanceof AppError && safeErrors.has(error.code) ? error.code : 'background_failed';
}

export function assertBackgroundAccess(principal: Principal, deviceId: string, projectId: string, names: string[]) {
  if (principal.assist) throw new AppError('assist_forbidden', 'Background execution is unavailable to Assist');
  if (!projectGranted(principal, deviceId, projectId)) throw new AppError('forbidden', 'Background project is outside the device grant');
  if ((principal.authorizationExpiresAt ?? Infinity) <= Date.now() || (principal.credentialExpiresAt ?? Infinity) <= Date.now()) throw new AppError('permissions_expired', 'Background authorization expired');
  for (const name of names) if (!toolVisible(principal, name)) throw new AppError('tool_forbidden', 'Background execution requires its process tools');
}

/**
 * Use the same Policy, editor fence and supervised Processes as Tools. Keeping the
 * admission receipt here lets cancellation reap a job even if it races start().
 * Cleanup deliberately retains ownership checks after an authorization is revoked.
 */
export function createBackgroundInvoker(tools: Tools, deviceId: string, assertCurrent: (principal: Principal, projectId: string) => void, allowAliases = true): BackgroundInvoker {
  return {
    async invoke(name, input, principal, signal) {
      const projectId = typeof input.projectId === 'string' ? input.projectId : '';
      if (name === 'stop_process') {
        const args = toolSchemas.stop_process.parse(input);
        await tools.processes.stop(principal.id, args.projectId, args.processId);
        const stopped = await tools.processes.wait(principal.id, args.projectId, { processId: args.processId, waitMs: 5000, until: 'finished', length: 1 });
        if (!stopped.finished) throw new AppError('cleanup_failed', 'Background process tree cleanup was not confirmed');
        return result({ id: args.processId, state: stopped.state, finished: stopped.finished });
      }
      const guard = () => {
        if (signal?.aborted) throw new AppError('cancelled', 'Background request cancelled');
        assertBackgroundAccess(principal, deviceId, projectId, [name]);
        assertCurrent(principal, projectId);
      };
      guard();
      if (name !== 'run_command' && name !== 'wait_process' && name !== 'write_process_input') throw new AppError('tool_forbidden', 'Unsupported background process tool');
      const args = toolSchemas[name].parse(input);
      const effective = tools.policy.project(args.projectId, principal, name === 'wait_process' ? 'read' : 'execute', deviceId);
      const originalAccess = effective.assertAccess;
      // Background frames never inherit device-wide paths, even from a full grant.
      const project = { ...effective, filesystemScope: 'project' as const, assertAccess: () => { originalAccess?.(); guard(); } };
      await tools.editor.ready;
      guard();
      if (name === 'wait_process') return result(await tools.processes.wait(principal.id, project.id, toolSchemas.wait_process.parse(args), signal));
      await tools.editor.assertWritable(project);
      guard();
      if (name === 'write_process_input') return result(await tools.processes.input(principal.id, project.id, toolSchemas.write_process_input.parse(args)));
      const command = toolSchemas.run_command.parse(args);
      if (!allowAliases && Object.hasOwn(project.commandAliases, command.executable)) throw new AppError('cli_alias_forbidden', 'CLI executable cannot be a command alias');
      const deadline = Math.min(principal.authorizationExpiresAt ?? Infinity, principal.credentialExpiresAt ?? Infinity, tools.policy.expiresAt ?? Infinity);
      const authorization = {
        authorizationId: principal.authorizationId, authorizationRevision: principal.authorizationRevision,
        ...(Number.isFinite(deadline) ? { authorizationExpiresAt: deadline } : {}),
      };
      let processId: string | undefined;
      try {
        const started = await tools.processes.start(project, principal.id, command, signal, authorization, { suppressRuntimeFailure: true });
        processId = started.id;
        guard();
        return result(await tools.processes.wait(principal.id, project.id, { processId, waitMs: command.waitMs, length: command.length, until: 'finished' }, signal));
      } catch (error) {
        if (processId) await this.invoke('stop_process', { projectId, processId }, principal);
        throw error;
      }
    },
  };
}

const receiptSchema = z.object({
  id: z.string().uuid(), state: z.enum(['starting', 'running', 'stopping', 'exited', 'failed', 'stopped', 'timed_out', 'interrupted']),
  finished: z.number().int().positive().optional(), exitCode: z.number().int().nullable().optional(), signal: z.string().nullable().optional(),
  output: z.string().default(''), outputBytes: z.number().int().min(0), totalOutputBytes: z.number().int().min(0), truncated: z.boolean(),
});
function processReceipt(value: ToolResult) {
  const body = value.structuredContent;
  if (value.isError) throw new AppError(typeof body?.error === 'string' && safeErrors.has(body.error) ? body.error : 'background_failed', 'Background process tool failed');
  const parsed = receiptSchema.safeParse(body);
  if (!parsed.success) throw new AppError('invalid_process_result', 'Invalid background process receipt');
  return parsed.data;
}

export interface BoundedCommand {
  executable: string; args: string[]; cwd?: string; timeoutMs: number; input?: string;
}
/** Output stays on the Runner; callers must only return a hash or validated inference JSON. */
export async function runBoundedCommand(invoker: BackgroundInvoker, projectId: string, principal: Principal, command: BoundedCommand, signal?: AbortSignal) {
  if (!Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 100 || command.timeoutMs > 300000) throw new AppError('invalid_command', 'Background command timeout is outside its bound');
  const controller = new AbortController();
  const aborted = () => controller.abort();
  signal?.addEventListener('abort', aborted, { once: true });
  if (signal?.aborted) controller.abort();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, command.timeoutMs);
  let processId: string | undefined, finished = false;
  let cleanup: Promise<void> | undefined;
  const stop = () => cleanup ??= (async () => {
    try {
      const stopped = await invoker.invoke('stop_process', { projectId, processId }, principal);
      if (stopped.isError) throw new Error('Stop rejected');
    } catch { throw new AppError('cleanup_failed', 'Background process tree cleanup was not confirmed'); }
  })();
  // input() can be waiting on a full stdin pipe. Stop the tree immediately on
  // cancellation so the pending write is released, rather than waiting for it.
  const stopOnAbort = () => { if (processId && !finished) void stop().catch(() => {}); };
  controller.signal.addEventListener('abort', stopOnAbort, { once: true });
  const check = (receipt?: z.infer<typeof receiptSchema>) => {
    if (controller.signal.aborted) throw new AppError(timedOut ? 'timeout' : 'cancelled', 'Background request ended');
    if (receipt && (receipt.totalOutputBytes > MAX_PROBE_OUTPUT_BYTES || receipt.truncated || Buffer.byteLength(receipt.output) > MAX_PROBE_OUTPUT_BYTES)) throw new AppError('output_limit', 'Background output exceeded its bound');
  };
  try {
    check();
    let receipt = processReceipt(await invoker.invoke('run_command', {
      projectId, executable: command.executable, args: command.args, cwd: command.cwd ?? '.',
      timeoutMs: command.timeoutMs, waitMs: 0, length: MAX_PROBE_OUTPUT_BYTES,
    }, principal, controller.signal));
    processId = receipt.id;
    finished = !!receipt.finished;
    check(receipt);
    if (command.input !== undefined && !finished) {
      // stdin keeps prompts out of argv and avoids Windows command-line limits.
      for (let offset = 0; offset < command.input.length;) {
        check();
        let end = Math.min(offset + 16384, command.input.length);
        if (end < command.input.length && /[\uD800-\uDBFF]/.test(command.input[end - 1]!)) end--;
        const input = command.input.slice(offset, end);
        const written = await invoker.invoke('write_process_input', { projectId, processId, input, close: end >= command.input.length }, principal, controller.signal);
        if (written.isError) throw new AppError('cli_failed', 'CLI input was rejected');
        offset = end;
      }
    }
    while (!finished) {
      check();
      receipt = processReceipt(await invoker.invoke('wait_process', {
        projectId, processId, waitMs: 1000, until: 'output', cursor: receipt.totalOutputBytes, length: MAX_PROBE_OUTPUT_BYTES,
      }, principal, controller.signal));
      if (receipt.id !== processId) throw new AppError('invalid_process_result', 'Background process identity changed');
      finished = !!receipt.finished;
      check(receipt);
    }
    // The last wait may only contain the final delta. Read the complete bounded tail.
    receipt = processReceipt(await invoker.invoke('wait_process', { projectId, processId, waitMs: 0, until: 'finished', cursor: 0, length: MAX_PROBE_OUTPUT_BYTES }, principal, controller.signal));
    check(receipt);
    if (receipt.id !== processId || !receipt.finished || receipt.totalOutputBytes !== Buffer.byteLength(receipt.output)) throw new AppError('invalid_process_result', 'Incomplete background process output');
    if (receipt.state === 'timed_out') throw new AppError('timeout', 'Background request timed out');
    if (receipt.state === 'stopped' || receipt.state === 'interrupted') throw new AppError('cancelled', 'Background process was stopped');
    return { output: receipt.output, exitCode: receipt.exitCode ?? null, signal: receipt.signal ?? null, state: receipt.state };
  } catch (error) {
    if (controller.signal.aborted) throw new AppError(timedOut ? 'timeout' : 'cancelled', 'Background request ended');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', aborted);
    controller.signal.removeEventListener('abort', stopOnAbort);
    if (cleanup) await cleanup;
    else if (processId && !finished) await stop();
  }
}

export async function runWatchProbe(invoker: BackgroundInvoker, input: WatchProbeMessage, signal?: AbortSignal): Promise<{ hash: string }> {
  const request = watchProbeSchema.parse(input);
  const completed = await runBoundedCommand(invoker, request.projectId, request.principal, {
    executable: request.executable, args: request.args, cwd: request.cwd, timeoutMs: request.timeoutMs ?? MAX_PROBE_TIMEOUT_MS,
  }, signal);
  if ((completed.state !== 'exited' && completed.state !== 'failed') || completed.exitCode === null) throw new AppError('probe_failed', 'Probe did not complete normally');
  return { hash: createHash('sha256').update(JSON.stringify([completed.output, completed.exitCode, completed.signal])).digest('hex') };
}
