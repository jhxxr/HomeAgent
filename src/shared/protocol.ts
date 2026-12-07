import { z } from 'zod';
import { remotePermissionsSchema } from './permissions.js';
import { assistContextSchema, assistDescriptorSchema, assistMultiDescriptorSchema, assistCleanupSchema, ASSIST_FEATURE, ASSIST_MULTI_FEATURE } from './assist.js';
import { SCOPES, MACHINE_SCOPES, BINDING_MODES } from './agent.js';
export { SCOPES, MACHINE_SCOPES, BINDING_MODES } from './agent.js';
export type { BindingMode } from './agent.js';

export const VERSION = '2.3.2';
export const RUNNER_PROTOCOL = 2;
export const MAX_FRAME = 2 * 1024 * 1024;
export type Scope = typeof SCOPES[number];
export const principalSchema = z.object({
  id: z.string().max(200),
  // Read-only migration hint for old stored grants and old Runners; never issued by v2.
  agentRole: z.enum(['worker', 'supervisor', 'observer']).optional(),
  bindingMode: z.enum(BINDING_MODES).optional(),
  displayName: z.string().trim().min(1).max(128).optional(),
  scopes: z.array(z.enum(SCOPES)),
  devices: z.array(z.string()).nullable(),
  projects: z.array(z.string()).nullable(),
  projectGrants: z.record(z.string(), z.array(z.string())).optional(),
  tools: z.array(z.string().max(64)).max(100).optional(),
  /** Restricts cloud handover credentials to named durable works; never grants general project execution. */
  workIds: z.array(z.string().uuid()).max(100).optional(),
  authorizationId: z.string().max(200).optional(),
  authorizationExpiresAt: z.number().int().positive().optional(),
  authorizationRevision: z.number().int().min(0).optional(),
  machineAccess: z.boolean().optional(),
  unrestrictedExecution: z.boolean().optional(),
  /** Server-issued runtime constraint; callers cannot elevate or choose it. */
  runtimeWorktreeOnly: z.boolean().optional(),
  credentialExpiresAt: z.number().int().positive().optional(),
  assist: assistContextSchema.optional(),
});
export type Principal = z.infer<typeof principalSchema>;
/** Read-time defaults preserve old credentials without updating stored grants or expiry. */
export function normalizePrincipal<T extends Principal>(principal: T) {
  const scopes = principal.scopes.filter(scope => MACHINE_SCOPES.some(machine => machine === scope));
  return {
    ...principal,
    agentRole: undefined,
    bindingMode: principal.bindingMode ?? 'bound_projects',
    displayName: principal.displayName ?? principal.id,
    // Read tools can contain optional execution branches (for example external LSP).
    // Strip effective mutation scopes before forwarding to an unchanged protocol-v2 Runner.
    scopes: principal.agentRole === 'observer' ? scopes.filter(scope => scope === 'read') : scopes,
    ...(principal.bindingMode === 'none' ? { devices: [], projects: [], projectGrants: {}, machineAccess: false, unrestrictedExecution: false } : {}),
  };
}
export function projectGranted(principal: Principal, deviceId: string, projectId: string): boolean {
  return principal.bindingMode !== 'none' && (!principal.devices || principal.devices.includes(deviceId))
    && (!principal.projects || principal.projects.includes(projectId))
    && (!principal.projectGrants || !!principal.projectGrants[deviceId]?.includes(projectId));
}
export const projectViewSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().max(128),
  readOnly: z.boolean(),
  allowGitWrite: z.boolean().default(false),
  allowGitNetwork: z.boolean().default(false),
  allowGitPush: z.boolean().default(false),
  commandMode: z.enum(['allowlist', 'unrestricted']).default('allowlist'),
  filesystemScope: z.enum(['project', 'device']).default('project'),
  commands: z.array(z.string().max(512)).max(64),
  commandAliasNames: z.array(z.string().max(64)).max(64).optional(),
  environmentNames: z.array(z.string().max(64)).max(64).optional(),
});
export const resultSchema = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(MAX_FRAME) })).max(8),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});
export type ToolResult = z.infer<typeof resultSchema>;
export const jobViewSchema = z.object({
  id: z.string().uuid(), owner: z.string().min(1).max(200), projectId: z.string().min(1).max(64),
  executable: z.string().max(512), revision: z.number().int().min(0),
  started: z.number().int().positive(), finished: z.number().int().positive().optional(),
  state: z.enum(['starting', 'running', 'stopping', 'exited', 'failed', 'stopped', 'timed_out', 'interrupted']),
  exitCode: z.number().int().nullable().optional(), signal: z.string().max(64).nullable().optional(),
  outputBytes: z.number().int().min(0).max(64 * 1024 * 1024), truncated: z.boolean(),
  totalOutputBytes: z.number().int().min(0).optional(),
  authorizationId: z.string().max(200).optional(),
  authorizationExpiresAt: z.number().int().positive().optional(),
  authorizationRevision: z.number().int().min(0).optional(),
  assist: assistContextSchema.optional(),
});
export type JobView = z.infer<typeof jobViewSchema>;
export const terminalJob = (job: Pick<JobView, 'state'>) => !['starting', 'running', 'stopping'].includes(job.state);
const backgroundTarget = {
  id: z.string().uuid(), projectId: projectViewSchema.shape.id, principal: principalSchema,
};
const commandText = z.string().min(1).max(4096).refine(value => !value.includes('\0'));
export const watchProbeSchema = z.object({
  type: z.literal('watch_probe'), ...backgroundTarget, executable: commandText,
  args: z.array(z.string().max(8192).refine(value => !value.includes('\0'))).max(256),
  cwd: commandText.optional(), timeoutMs: z.number().int().min(100).max(10000).optional(),
}).strict();
export const llmGenerateSchema = z.object({
  type: z.literal('llm_generate'), ...backgroundTarget,
  prompt: z.string().min(1).max(786432).refine(value => Buffer.byteLength(value) <= 786432),
  claudeSessionId: z.string().uuid().optional(), executable: commandText.optional(),
}).strict();
const backgroundError = z.string().min(1).max(128);
export const watchProbeResultSchema = z.object({
  type: z.literal('watch_probe_result'), id: z.string().uuid(),
  hash: z.union([z.string().regex(/^[a-f0-9]{64}$/), z.literal('')]),
  changed: z.boolean().optional(), error: backgroundError.optional(),
}).strict().refine(value => !!value.hash || !!value.error, 'An unsuccessful probe requires an error');
export const llmResultSchema = z.object({
  type: z.literal('llm_result'), id: z.string().uuid(), text: z.string().max(65536).refine(value => Buffer.byteLength(value) <= 65536),
  claudeSessionId: z.string().uuid().optional(), error: backgroundError.optional(),
}).strict();
export const runnerProcessFailurePayloadSchema = z.object({
  jobId: z.string().uuid(), owner: z.string().min(1).max(200),
  authorizationId: z.string().max(200).optional(), authorizationRevision: z.number().int().min(0).optional(),
  exitCode: z.number().int().nullable().optional(), signal: z.string().max(64).nullable().optional(),
  lines: z.array(z.string().max(512)).max(80),
}).strict();
export const runtimeEventSchema = z.object({
  type: z.literal('runtime_event'), eventId: z.string().uuid(), projectId: projectViewSchema.shape.id,
  event: z.literal('runner.process_failed'), payload: runnerProcessFailurePayloadSchema,
}).strict();
export type WatchProbeMessage = z.infer<typeof watchProbeSchema>;
export type LlmGenerateMessage = z.infer<typeof llmGenerateSchema>;
export type WatchProbeResultMessage = z.infer<typeof watchProbeResultSchema>;
export type LlmResultMessage = z.infer<typeof llmResultSchema>;
export type RuntimeEventMessage = z.infer<typeof runtimeEventSchema>;
export const runtimeAuthorizationsSchema = z.object({
  type: z.literal('runtime_authorizations'),
  authorizations: z.array(z.object({
    id: z.string().min(9).max(200).startsWith('runtime:'), revision: z.number().int().min(0),
  }).strict()).max(1000).refine(value => new Set(value.map(item => item.id)).size === value.length, 'Runtime authorization IDs must be unique'),
}).strict();
export const agentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'), protocol: z.literal(RUNNER_PROTOCOL),
    name: z.string().min(1).max(128), platform: z.string().max(64),
    version: z.string().max(32), projects: z.array(projectViewSchema).max(100),
    instanceId: z.string().uuid(),
    capabilities: z.array(z.string().max(64)).max(64),
    assist: z.object({ feature: z.enum([ASSIST_FEATURE, ASSIST_MULTI_FEATURE]), sessionId: z.string().uuid() }).strict().optional(),
  }).strict(),
  z.object({ type: z.literal('assist_approved'), sessionId: z.string().uuid(), localConsentRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('assist_ended'), sessionId: z.string().uuid(), localConsentRevision: z.number().int().positive(), cleanup: assistCleanupSchema, reason: z.string().max(128) }).strict(),
  z.object({ type: z.literal('permissions_applied'), revision: z.number().int().min(0), projects: z.array(projectViewSchema).max(100), error: z.string().max(512).optional() }),
  z.object({ type: z.literal('result'), id: z.string().uuid(), result: resultSchema }),
  z.object({ type: z.literal('job_update'), job: jobViewSchema }),
  z.object({ type: z.literal('jobs_snapshot'), snapshotId: z.string().uuid(), page: z.number().int().min(0).max(100), done: z.boolean(), jobs: z.array(jobViewSchema).max(100) }),
  watchProbeResultSchema, llmResultSchema, runtimeEventSchema,
]);
export const relayMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('welcome'), protocol: z.literal(RUNNER_PROTOCOL), deviceId: z.string(), permissions: remotePermissionsSchema, authorizations: z.array(z.object({ id: z.string().max(200), revision: z.number().int().min(0) })).max(10000), runtimeFeatures: z.array(z.string().max(64)).max(16).optional() }),
  z.object({ type: z.literal('assist_welcome'), protocol: z.literal(RUNNER_PROTOCOL), feature: z.literal(ASSIST_FEATURE), descriptor: assistDescriptorSchema, permissions: remotePermissionsSchema }).strict(),
  z.object({ type: z.literal('assist_multi_welcome'), protocol: z.literal(RUNNER_PROTOCOL), feature: z.literal(ASSIST_MULTI_FEATURE), descriptor: assistMultiDescriptorSchema, permissions: remotePermissionsSchema }).strict(),
  z.object({ type: z.literal('assist_active'), sessionId: z.string().uuid(), localConsentRevision: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('assist_stop'), sessionId: z.string().uuid(), reason: z.string().max(128) }).strict(),
  z.object({ type: z.literal('permissions'), permissions: remotePermissionsSchema }),
  z.object({ type: z.literal('authorization_changed'), authorizationId: z.string().max(200) }),
  z.object({
    type: z.literal('call'), id: z.string().uuid(), tool: z.string().max(64),
    args: z.record(z.string(), z.unknown()), principal: principalSchema,
  }),
  z.object({ type: z.literal('cancel'), id: z.string().uuid() }),
  watchProbeSchema, llmGenerateSchema, runtimeAuthorizationsSchema,
  z.object({ type: z.literal('runtime_event_ack'), eventId: z.string().uuid(), disposition: z.enum(['persisted', 'ignored']) }).strict(),
]);
export type AgentMessage = z.infer<typeof agentMessageSchema>;
export type RelayMessage = z.infer<typeof relayMessageSchema>;
export function result(value: unknown, isError = false): ToolResult {
  const structuredContent = value && typeof value === 'object' ? Array.isArray(value) ? { items: value } : value as Record<string, unknown> : undefined;
  const output: ToolResult = { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(structuredContent ? { structuredContent } : {}), ...(isError ? { isError } : {}) };
  if (Buffer.byteLength(JSON.stringify(output)) > MAX_FRAME - 4096) return { content: [{ type: 'text', text: JSON.stringify({ error: 'result_limit', message: 'Result exceeds the transport limit; narrow the query or requested range' }) }], isError: true };
  return output;
}
export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}
