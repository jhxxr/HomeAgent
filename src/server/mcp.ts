import { Server, createMcpHandler, SUPPORTED_PROTOCOL_VERSIONS, type AuthInfo, type Tool } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { AppError, VERSION, errorText, projectGranted, result, type Principal } from '../shared/protocol.js';
import {
  delegationToolDefinitions, delegationToolSchemas, delegationToolVisible,
  type DelegationArguments, type DelegationQueueReceipt, type DelegationToolName,
} from '../shared/delegation.js';
import { workspaceToolDefinitions, workspaceToolSchemas, workspaceToolVisible, type WorkspaceToolName } from '../shared/workspace.js';
import { hash, type ClientToken, type Store } from './store.js';
import type { Hub } from './hub.js';
import type { ServerRuntime } from './runtime.js';

interface DelegationRuntimeMethods {
  delegateRun(principal: Principal, args: DelegationArguments['delegate_run']): DelegationQueueReceipt;
  steerOrReply(principal: Principal, args: DelegationArguments['steer_or_reply']): DelegationQueueReceipt;
  resolveApproval(principal: Principal, args: DelegationArguments['resolve_approval']): unknown;
  inspectRuns(principal: Principal, args: DelegationArguments['inspect_runs']): unknown;
  listRunners(principal: Principal): unknown;
}

type RuntimeFacade = ServerRuntime & DelegationRuntimeMethods;
const queueReceiptSchema = z.object({
  runId: z.string().uuid(), eventId: z.string().uuid(), sessionId: z.string().uuid().nullable(),
  status: z.literal('queued'), inserted: z.boolean().optional(),
});

function requireRuntime(runtime: ServerRuntime | undefined): RuntimeFacade {
  if (!runtime) throw new AppError('runtime_unavailable', 'Delegation runtime is not configured', 503);
  return runtime as RuntimeFacade;
}

function requireTool(principal: ClientToken, name: DelegationToolName) {
  if (!delegationToolVisible(principal, name)) throw new AppError('tool_forbidden', 'This credential cannot use that delegation tool', 403);
}

function requireScope(runtime: RuntimeFacade, principal: ClientToken, key: string, write: boolean) {
  const scope = runtime.store.getScope(key);
  const needed = write ? 'write' : 'read';
  if (!scope || !principal.scopes.includes(needed) || !projectGranted(principal, scope.deviceId, scope.projectId)) {
    throw new AppError('scope_forbidden', 'This credential cannot access that runtime scope', 403);
  }
  if (write) {
    const current = runtime.requireScope(key);
    if (!current.enabled) throw new AppError('scope_forbidden', 'This runtime scope is disabled', 403);
  }
  return scope;
}

function requireRunScope(runtime: RuntimeFacade, principal: ClientToken, id: string, write: boolean, expectedScope?: string) {
  const event = runtime.store.getEvent(id);
  const session = runtime.store.getSession(id) ?? (event?.sessionId ? runtime.store.getSession(event.sessionId) : undefined);
  const key = event?.scopeKey ?? session?.scopeKey;
  if (!key) throw new AppError('run_not_found', 'Run not found', 404);
  requireScope(runtime, principal, key, write);
  if (session && session.scopeKey !== key) throw new AppError('runtime_contract', 'Run and session scopes do not match', 500);
  if (expectedScope && key !== expectedScope) throw new AppError('run_scope_mismatch', 'Run does not belong to the requested scope', 409);
  return key;
}

function queueResult(receipt: DelegationQueueReceipt) {
  if (!queueReceiptSchema.safeParse(receipt).success) {
    throw new AppError('runtime_contract', 'Runtime returned an invalid queue receipt', 500);
  }
  return {
    run_id: receipt.runId,
    event_id: receipt.eventId,
    session_id: receipt.sessionId,
    status: 'queued',
    ...(typeof receipt.inserted === 'boolean' ? { inserted: receipt.inserted } : {}),
  };
}

function authorizedTools(principal: ClientToken): Tool[] {
  return [
    ...delegationToolDefinitions.filter(tool => delegationToolVisible(principal, tool.name as DelegationToolName)),
    ...workspaceToolDefinitions.filter(tool => workspaceToolVisible(principal, tool.name as WorkspaceToolName)),
  ] as Tool[];
}

function runnerResult(runtime: RuntimeFacade, principal: ClientToken, value: unknown) {
  if (!Array.isArray(value)) throw new AppError('runtime_contract', 'Runtime returned an invalid Runner listing', 500);
  return value.flatMap(runner => {
    if (!runner || typeof runner.id !== 'string' || principal.devices && !principal.devices.includes(runner.id)) return [];
    const projects = Array.isArray(runner.projects) ? runner.projects.filter((project: { id?: unknown } | null) => typeof project?.id === 'string' && projectGranted(principal, runner.id, project.id)) : [];
    const scopes = Array.isArray(runner.scopes) ? runner.scopes.filter((item: { scope_key?: unknown } | null) => {
      const binding = typeof item?.scope_key === 'string' ? runtime.store.getScope(item.scope_key) : undefined;
      return !!binding && binding.deviceId === runner.id && projectGranted(principal, binding.deviceId, binding.projectId);
    }) : [];
    // Device grants alone must not reveal a machine whose projects are all outside this credential.
    return projects.length || scopes.length ? [{ ...runner, projects, ...(Array.isArray(runner.scopes) ? { scopes } : {}) }] : [];
  });
}

/** Scope-aware legacy delegation and durable work handoffs share transport authentication. */
export function createMcpEndpoint(store: Store, _hub: Hub, publicUrl: string, runtime?: ServerRuntime) {
  const handler = createMcpHandler(({ authInfo }) => {
    const initialPrincipal = authInfo?.extra?.principal as ClientToken | undefined;
    if (!initialPrincipal) throw new AppError('unauthorized', 'Validated authentication context required', 401);
    const server = new Server({
      name: 'homeagent', title: 'HomeAgent', version: VERSION, websiteUrl: publicUrl,
      icons: [{ src: new URL('/assets/icon.png', publicUrl).href, mimeType: 'image/png', sizes: ['1254x1254'] }],
    }, {
      capabilities: { tools: {} }, supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' }, 'server/discover': { ttlMs: 0, cacheScope: 'private' } },
    });
    const currentPrincipal = () => {
      const current = store.tokenByHash(initialPrincipal.tokenHash);
      if (!current) throw new AppError('credential_revoked', 'Credential is no longer valid', 401);
      return current;
    };

    server.setRequestHandler('tools/list', async () => ({ tools: authorizedTools(currentPrincipal()) }));
    server.setRequestHandler('tools/call', async request => {
      let mutationStarted = false;
      try {
        // The token and effective grants may have changed since transport authentication or tools/list.
        const current = currentPrincipal();
        const name = request.params.name as DelegationToolName;
        if (Object.hasOwn(workspaceToolSchemas, name)) {
          const workTool = name as unknown as WorkspaceToolName;
          if (!workspaceToolVisible(current, workTool)) throw new AppError('tool_forbidden', 'This credential cannot use that work operation', 403);
          const activeRuntime = requireRuntime(runtime);
          const args = workspaceToolSchemas[workTool].parse(request.params.arguments ?? {});
          mutationStarted = workTool !== 'inspect_work';
          return result(activeRuntime.workspaces.call(current, workTool, args));
        }
        if (!Object.hasOwn(delegationToolSchemas, name)) throw new AppError('unknown_tool', 'Unknown MCP tool', 404);
        requireTool(current, name);
        const activeRuntime = requireRuntime(runtime);
        const rawArgs = request.params.arguments ?? {};
        let response: unknown, argsForAudit: unknown = rawArgs, auditScopeKey = '';
        switch (name) {
          case 'delegate_run': {
            const args = delegationToolSchemas.delegate_run.parse(rawArgs);
            argsForAudit = args; auditScopeKey = args.scope_key;
            requireScope(activeRuntime, current, args.scope_key, true);
            if (typeof activeRuntime.delegateRun !== 'function') throw new AppError('runtime_unavailable', 'Delegation runtime is not ready', 503);
            mutationStarted = true;
            response = queueResult(activeRuntime.delegateRun(current, args));
            break;
          }
          case 'steer_or_reply': {
            const args = delegationToolSchemas.steer_or_reply.parse(rawArgs);
            argsForAudit = args;
            auditScopeKey = requireRunScope(activeRuntime, current, args.run_id, true);
            if (typeof activeRuntime.steerOrReply !== 'function') throw new AppError('runtime_unavailable', 'Delegation runtime is not ready', 503);
            mutationStarted = true;
            response = queueResult(activeRuntime.steerOrReply(current, args));
            break;
          }
          case 'resolve_approval': {
            const args = delegationToolSchemas.resolve_approval.parse(rawArgs);
            argsForAudit = args;
            const call = activeRuntime.store.getDeferred(args.approval_id);
            if (!call) throw new AppError('approval_not_found', 'Approval not found', 404);
            auditScopeKey = call.scopeKey;
            requireScope(activeRuntime, current, call.scopeKey, true);
            if (call.expiresAt <= Date.now()) throw new AppError('approval_expired', 'Approval has expired', 410);
            if (call.state !== 'pending' || call.decision !== null) throw new AppError('approval_consumed', 'Approval already resolved', 409);
            if (typeof activeRuntime.resolveApproval !== 'function') throw new AppError('runtime_unavailable', 'Delegation runtime is not ready', 503);
            mutationStarted = true;
            response = activeRuntime.resolveApproval(current, args);
            break;
          }
          case 'inspect_runs': {
            const args = delegationToolSchemas.inspect_runs.parse(rawArgs);
            argsForAudit = args; auditScopeKey = args.scope_key ?? '';
            if (args.scope_key) requireScope(activeRuntime, current, args.scope_key, false);
            if (args.run_id) auditScopeKey = requireRunScope(activeRuntime, current, args.run_id, false, args.scope_key);
            if (typeof activeRuntime.inspectRuns !== 'function') throw new AppError('runtime_unavailable', 'Delegation runtime is not ready', 503);
            response = activeRuntime.inspectRuns(current, args);
            break;
          }
          case 'list_runners': {
            const args = delegationToolSchemas.list_runners.parse(rawArgs);
            argsForAudit = args;
            if (typeof activeRuntime.listRunners !== 'function') throw new AppError('runtime_unavailable', 'Delegation runtime is not ready', 503);
            response = runnerResult(activeRuntime, current, activeRuntime.listRunners(current));
            break;
          }
        }
        const scope = auditScopeKey ? activeRuntime.store.getScope(auditScopeKey) : undefined;
        store.audit({ principal: current.id, deviceId: scope?.deviceId ?? '', projectId: scope?.projectId ?? '', tool: name,
          argsHash: hash(JSON.stringify(argsForAudit)), status: 'ok', durationMs: 0 });
        return result(response);
      } catch (error) {
        const code = error instanceof AppError ? error.code : error instanceof z.ZodError ? 'invalid_input' : 'invalid_call';
        const message = error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ') : errorText(error);
        // Authorization/input failures precede mutation; an internal failure after dispatch may follow a commit.
        return result({ error: code, message, outcomeUnknown: mutationStarted && !(error instanceof AppError && error.status < 500) }, true);
      }
    });
    return server;
  }, { legacy: 'stateless', maxRequestBodySize: 512 * 1024 });
  return { handler, node: toNodeHandler(handler, { maxRequestBodySize: 512 * 1024 }) };
}

export type { AuthInfo };
