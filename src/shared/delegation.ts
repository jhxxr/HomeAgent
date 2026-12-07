import { z } from 'zod';
import { normalizePrincipal, projectGranted, type Principal } from './protocol.js';
import { harnessKindSchema } from './protocol-v2.js';

const scopeKey = z.string().max(125).regex(/^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.:-]{1,120}$/);
const runId = z.string().uuid();
const approvalId = z.string().uuid();
const humanText = (max: number) => z.string().min(1).max(max).refine(value => value.trim().length > 0 && !value.includes('\0'));
const dedupeKey = humanText(200);

/** Strict public arguments for the five coarse-grained delegation tools. */
export const delegationToolSchemas = {
  delegate_run: z.object({
    scope_key: scopeKey,
    prompt: humanText(32768),
    harness: harnessKindSchema.optional(),
    isolated_worktree: z.boolean().optional(),
    dedupe_key: dedupeKey.optional(),
  }).strict(),
  steer_or_reply: z.object({
    run_id: runId,
    message: humanText(32768),
    harness: harnessKindSchema.optional(),
    dedupe_key: dedupeKey.optional(),
  }).strict(),
  resolve_approval: z.object({
    approval_id: approvalId,
    decision: z.enum(['approve', 'reject']),
    note: z.string().max(2000).optional().refine(value => value === undefined || !value.includes('\0')),
  }).strict(),
  inspect_runs: z.object({
    scope_key: scopeKey.optional(),
    run_id: runId.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  list_runners: z.object({}).strict(),
} as const;

export type DelegationToolName = keyof typeof delegationToolSchemas;
export type DelegationArguments = { [K in DelegationToolName]: z.infer<(typeof delegationToolSchemas)[K]> };
export type Harness = z.infer<typeof harnessKindSchema>;

/** Queue receipts returned by the synchronous runtime facade; IDs are not inferred by MCP. */
export interface DelegationQueueReceipt {
  runId: string;
  eventId: string;
  sessionId: string | null;
  status: 'queued';
  inserted?: boolean;
}

export const delegationToolDefinitions = ([
  {
    name: 'delegate_run',
    description: 'Queue an autonomous run in one explicitly authorized runtime scope. Returns immediately with the run, event and any already-assigned session IDs; this does not wait for execution.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'steer_or_reply',
    description: 'Queue a follow-up message for an authorized run, optionally handing the same session to another harness. Returns immediately with the accepted event and session identifiers.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'resolve_approval',
    description: 'Approve or reject one authorized, unexpired deferred tool call. Approval is bound to the runtime approval record and its scope.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_runs',
    description: 'Inspect run status and bounded summaries for scopes and projects authorized to this client.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_runners',
    description: 'List Runner status and project aliases visible to this client; unauthorized devices and projects are omitted.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] satisfies Array<{ name: DelegationToolName; description: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } }>).map(tool => ({ ...tool, inputSchema: z.toJSONSchema(delegationToolSchemas[tool.name], { target: 'draft-7' }) }));

export const delegationToolScopes = {
  delegate_run: 'write', steer_or_reply: 'write', resolve_approval: 'write', inspect_runs: 'read', list_runners: 'read',
} satisfies Record<DelegationToolName, 'read' | 'write'>;

/** Each constrained credential must explicitly name the exact delegation tool it may use. */
export function delegationToolVisible(principal: Principal, name: DelegationToolName): boolean {
  const current = normalizePrincipal(principal);
  if (current.assist || current.workIds !== undefined || current.bindingMode === 'none' || current.tools && !current.tools.includes(name)) return false;
  if ((current.authorizationExpiresAt ?? Infinity) <= Date.now() || (current.credentialExpiresAt ?? Infinity) <= Date.now()) return false;
  if (current.devices?.length === 0 || current.projects?.length === 0) return false;
  if (current.projectGrants && !Object.entries(current.projectGrants).some(([deviceId, projects]) => projects.some(projectId => projectGranted(current, deviceId, projectId)))) return false;
  return current.scopes.includes(delegationToolScopes[name]);
}
