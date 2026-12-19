import { z } from 'zod';
import { principalSchema, MAX_FRAME } from './protocol.js';
import { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES, memoryIndexLineCount } from './memory-limits.js';
import { workExecutionSchema, workMetricsSchema, workResultSchema } from './workspace.js';
import { workFailureSchema } from './workspace-failure.js';
import { workspaceGitSnapshotSchema, workspaceGitConflictSchema } from './workspace-git.js';

export const harnessKindSchema = z.enum(['claude', 'codex', 'pi']);
export type HarnessKind = z.infer<typeof harnessKindSchema>;
export const thinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const accessModeSchema = z.enum(['readonly', 'worktree', 'full', 'native_full']);
export type AccessMode = z.infer<typeof accessModeSchema>;
const identifier = z.string().uuid();
const singleLine = z.string().min(1).max(4096).refine(value => !/[\0\r\n]/.test(value));
const boundedText = (max: number) => z.string().max(max).refine(value => Buffer.byteLength(value) <= max);
export const memoryIndexSchema = boundedText(MEMORY_INDEX_MAX_BYTES).refine(value => memoryIndexLineCount(value) <= MEMORY_INDEX_MAX_LINES);
export const installedHarnessSchema = z.object({
  kind: harnessKindSchema, executablePath: singleLine, nodeScriptPath: singleLine.optional(), version: z.string().max(256),
}).strict();
export type InstalledHarnessInfo = z.infer<typeof installedHarnessSchema>;
export const bridgeActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('set_followup'), delaySec: z.number().int().min(15).max(86400), prompt: z.string().min(1).max(8192) }).strict(),
  z.object({ kind: z.literal('delegate_peer'), targetHarness: harnessKindSchema, prompt: z.string().min(1).max(32768) }).strict(),
  z.object({ kind: z.literal('send_outbox'), level: z.enum(['info', 'warn', 'critical']), title: z.string().min(1).max(512), body: z.string().min(1).max(16384), fingerprint: z.string().min(1).max(256).optional() }).strict(),
  z.object({ kind: z.literal('ask_permission'), toolName: z.string().min(1).max(256), toolArgs: z.record(z.string(), z.unknown()), riskReason: z.string().min(1).max(4096), diffPreview: boundedText(24000).optional() }).strict(),
]);
export type BridgeAction = z.infer<typeof bridgeActionSchema>;
export const oneShotApprovalSchema = z.object({ cmdDigest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive() }).strict();
export type OneShotApproval = z.infer<typeof oneShotApprovalSchema>;
const harnessModelSchema = z.object({
  harness: harnessKindSchema, id: singleLine.max(128), label: singleLine.max(128).optional(),
  thinking: z.array(thinkingLevelSchema).max(8).optional(),
});
export type HarnessModel = z.infer<typeof harnessModelSchema>;
export const runnerHelloV2Schema = z.object({
  type: z.literal('runner.hello'), runnerId: identifier, platform: z.enum(['win32', 'linux', 'darwin', 'aix', 'freebsd', 'openbsd', 'sunos', 'android', 'haiku', 'cygwin', 'netbsd']),
  harnesses: z.array(installedHarnessSchema).max(3), workspaces: z.record(z.string(), singleLine),
  models: z.array(harnessModelSchema).max(200).optional(),
}).strict();
export const runInitAckSchema = z.object({
  type: z.literal('run.init_ack'), eventId: identifier, sessionId: identifier,
  vendorSessionId: z.string().min(1).max(4096).optional(), worktreePath: singleLine, branchName: z.string().max(256),
  memoryIndex: memoryIndexSchema.optional(),
  workBase: workspaceGitSnapshotSchema.optional(),
}).strict();
export const runProgressSchema = z.object({ type: z.literal('run.progress'), eventId: identifier, sessionId: identifier, summary: boundedText(2048), model: boundedText(256).refine(value => value.trim().length > 0 && !/[\0\r\n]/.test(value)).optional() }).strict();
export const runBridgeRequestSchema = z.object({
  type: z.literal('run.bridge_request'), requestId: identifier, eventId: identifier, sessionId: identifier, scopeKey: singleLine, action: bridgeActionSchema,
}).strict();
export type RunBridgeRequest = z.infer<typeof runBridgeRequestSchema>;
export const runFinishedSchema = z.object({
  type: z.literal('run.finished'), eventId: identifier, sessionId: identifier, vendorSessionId: z.string().max(4096).optional(),
  outcome: z.enum(['completed', 'deferred', 'failed', 'cancelled']), finalText: boundedText(65536), diffStat: boundedText(16384).optional(), error: boundedText(2048).optional(), memoryIndex: memoryIndexSchema.optional(),
  workResult: workResultSchema.optional(), workOutput: workspaceGitSnapshotSchema.optional(), workConflict: workspaceGitConflictSchema.optional(),
  workMetrics: workMetricsSchema.optional(),
  workFailure: workFailureSchema.optional(),
  workRetrySafety: z.enum(['not_started', 'unchanged_plan']).optional(),
}).strict().refine(item => !item.workFailure || (item.outcome === 'failed' || item.outcome === 'cancelled')
  && !item.workConflict && !item.workResult && !item.workOutput, 'Failure categories require a terminal failure without a conflicting result')
  .refine(item => !item.workRetrySafety || item.outcome === 'failed' && !item.finalText && item.memoryIndex === undefined && item.diffStat === undefined
    && (item.workRetrySafety === 'not_started'
      ? item.workFailure === 'engine_unavailable' && item.workMetrics?.kind === 'runner' && item.vendorSessionId === undefined
      : (item.workFailure === 'quota' || item.workFailure === 'network') && item.workMetrics?.kind === 'adapter'),
  'Retry safety requires an unambiguous terminal Runner receipt');
export type RunFinished = z.infer<typeof runFinishedSchema>;
export const runExecuteSchema = z.object({
  type: z.literal('run.execute'), eventId: identifier, sessionId: identifier, scopeKey: singleLine,
  projectSlug: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), harness: harnessKindSchema,
  model: singleLine.max(128).optional(), thinking: thinkingLevelSchema.optional(), access: accessModeSchema.default('worktree'),
  principal: principalSchema, vendorSessionId: z.string().min(1).max(4096).optional(),
  worktreePath: singleLine.optional(), branchName: z.string().max(256).optional(),
  useIsolatedWorktree: z.boolean(), prompt: z.string().min(1).max(131072),
  oneShotApprovedDigest: oneShotApprovalSchema.optional(), maxTurns: z.number().int().min(1).max(20),
  timeoutMs: z.number().int().min(1000).max(3600000).default(900000), readOnly: z.boolean().default(false),
  memoryIndex: memoryIndexSchema.optional(),
  /** Only an explicit administrator draft may replace an existing local index. */
  replaceMemoryIndex: z.boolean().optional(),
  maintenance: z.boolean().default(false),
  work: workExecutionSchema.optional(),
  recentAlerts: z.array(z.object({ fingerprint: z.string().min(1).max(256), level: z.enum(['info', 'warn', 'critical']), title: z.string().min(1).max(512), body: z.string().min(1).max(16384), createdAt: z.number().int().positive() }).strict()).max(200).optional(),
}).strict();
// Older senders can omit access; parsing the frame supplies the worktree default.
export type RunExecute = Omit<z.output<typeof runExecuteSchema>, 'access'> & Pick<z.input<typeof runExecuteSchema>, 'access'>;
export const runBridgeResponseSchema = z.object({
  type: z.literal('run.bridge_response'), requestId: identifier, decision: z.enum(['allow', 'deny', 'defer']).optional(),
  ok: z.boolean(), message: boundedText(4096).optional(),
}).strict();
export type RunBridgeResponse = z.infer<typeof runBridgeResponseSchema>;
export const runCancelSchema = z.object({ type: z.literal('run.cancel'), eventId: identifier, reason: boundedText(2048) }).strict();
export const runnerToServerV2Schema = z.discriminatedUnion('type', [runnerHelloV2Schema, runInitAckSchema, runProgressSchema, runBridgeRequestSchema, runFinishedSchema]);
export const serverToRunnerV2Schema = z.discriminatedUnion('type', [runExecuteSchema, runBridgeResponseSchema, runCancelSchema]);
export type RunnerToServerMsg = z.infer<typeof runnerToServerV2Schema>;
export type ServerToRunnerMsg = z.infer<typeof serverToRunnerV2Schema>;
export const LOCAL_WORKSPACE_PARALLEL_CAPABILITY = 'workspace_parallel_v1';
export const LOCAL_WORKSPACE_REVIEW_CAPABILITY = 'workspace_readonly_review_v1';
export const LOCAL_WORKSPACE_PLANNING_CAPABILITY = 'workspace_planning_v1';
export const LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY = 'workspace_incremental_v1';
export const LOCAL_WORKSPACE_DIRECT_CAPABILITY = 'workspace_direct_file_v1';
export const LOCAL_WORKSPACE_METRICS_CAPABILITY = 'workspace_metrics_v1';
export const LOCAL_WORKSPACE_FAILURE_CAPABILITY = 'workspace_failure_v1';
export const LOCAL_WORKSPACE_FAILOVER_CAPABILITY = 'workspace_failover_v1';
export const LOCAL_WORKSPACE_CAPABILITY = 'workspace_reports_v1';
export const LOCAL_HARNESS_CAPABILITY = 'local_harness_v2';
export const LOCAL_HARNESS_MODEL_CAPABILITY = 'local_harness_model_v1';
export const LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY = 'local_harness_turn_settings_v1';
export const LOCAL_HARNESS_NATIVE_FULL_CAPABILITY = 'local_harness_native_full_v1';
export function workspaceParallelCompatible(a: RunExecute, b: RunExecute): boolean {
  return !!a.work?.parallel && !!b.work?.parallel && a.work.workId === b.work.workId && a.work.revision === b.work.revision
    && a.scopeKey === b.scopeKey && a.projectSlug === b.projectSlug && a.principal.authorizationId === b.principal.authorizationId
    && a.principal.authorizationRevision === b.principal.authorizationRevision && a.useIsolatedWorktree && b.useIsolatedWorktree
    && (a.access ?? 'worktree') === 'worktree' && (b.access ?? 'worktree') === 'worktree' && !a.maintenance && !b.maintenance
    && a.work.ownerSessionId !== b.work.ownerSessionId && a.work.executionId !== b.work.executionId && a.sessionId !== b.sessionId
    && (!a.worktreePath || !b.worktreePath || a.worktreePath !== b.worktreePath);
}
export function parseV2Frame(raw: string, direction: 'runner' | 'server') {
  if (Buffer.byteLength(raw) > MAX_FRAME) throw new Error('Runtime frame exceeds transport limit');
  return (direction === 'runner' ? runnerToServerV2Schema : serverToRunnerV2Schema).parse(JSON.parse(raw));
}
