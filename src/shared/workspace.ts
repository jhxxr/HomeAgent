import { z } from 'zod';
import type { WorkDiagnosis } from './workspace-failure.js';
import { normalizePrincipal, projectGranted, type Principal } from './protocol.js';
import { gitObjectIdSchema, workspaceGitSnapshotSchema, workspaceGitConflictSchema, type WorkspaceGitReceipt } from './workspace-git.js';

const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !value.includes('\0'));
export const workIdSchema = z.string().uuid();
export const workItemIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const workHarnessSchema = z.enum(['claude', 'codex', 'pi']);
export const artifactPathSchema = z.string().min(1).max(512).refine(value => !/[\\\0<>:"|?*]/.test(value) && !value.startsWith('/') && value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part)), 'Use a normalized relative file path inside the worktree');
export const artifactMediaSchema = z.enum(['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png', 'image/jpeg', 'image/webp']);
export const workConditionSchema = z.object({
  id: workItemIdSchema, text: text(2000), verification: z.enum(['command', 'artifact']).default('command'),
  command: z.object({ executable: text(4096), args: z.array(z.string().max(8192).refine(value => !value.includes('\0'))).max(64).default([]) }).strict().optional(),
  artifactPath: artifactPathSchema.optional(),
}).strict().refine(item => item.verification === 'command' ? !item.artifactPath : !item.command,
  'Bind a command condition to an executable and arguments, or an artifact condition to a path, never both');
const plannedPath = artifactPathSchema.refine(value => !/[\x00-\x1f\x7f]/.test(value)
  && value.split('/').every(part => !/^(?:\.git|\.homeagent|\.env|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part)),
  'Use a project-relative file or directory, not a wildcard, private path or device name');
export const maxPlannedModules = 8;
const pathsPerModule = 16;
const affectedTaskIds = z.array(workItemIdSchema).min(1).max(maxPlannedModules)
  .refine(ids => new Set(ids).size === ids.length, 'Affected module IDs must be unique');
export const workTaskInputSchema = z.object({
  id: workItemIdSchema.refine(value => !/^(?:__|peer_|integrate_)/.test(value), 'Module IDs starting with __, peer_ or integrate_ are reserved for generated stages'), title: text(200), instructions: text(8000),
  kind: z.enum(['implementation', 'review', 'integration', 'verification']).default('implementation'),
  dependsOn: z.array(workItemIdSchema).max(64).default([]), conditionIds: z.array(workItemIdSchema).max(64).default([]),
  harness: workHarnessSchema.optional(),
  writePaths: z.array(plannedPath).max(pathsPerModule).optional().describe('Optional file/directory boundary. Scope all modules to enable targeted revisions.'),
  reviewHarness: workHarnessSchema.optional().describe('Require an isolated read-only peer review of this implementation before releasing dependents.'),
}).strict();
const planningSchema = z.object({
  reviewHarness: workHarnessSchema.optional().describe('Require this engine to review the combined implementation before delivery.'),
}).strict().describe('Opt in to a read-only planning turn instead of supplying tasks. An empty object enables automatic decomposition.');
// A planner may describe the work, not grant tools, choose providers, invent
// checks, prescribe approvals or supply trusted review/delivery stages.
const plannedModulesSchema = z.array(workTaskInputSchema.pick({
  id: true, title: true, instructions: true, dependsOn: true, conditionIds: true,
}).extend({
  writePaths: z.array(plannedPath).max(pathsPerModule),
}).strict()).min(1).max(maxPlannedModules)
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 32768, 'Planned modules exceed 32 KiB');
export const workPreferencesSchema = z.object({
  allowedHarnesses: z.array(workHarnessSchema).min(1).max(3).default(['codex', 'claude', 'pi']),
  recheckFixes: z.literal(true).optional().describe('Require a pinned reviewer. After a correction each blocking reviewer must recheck the corrected tree with file evidence per finding before dependents or delivery can run. Uses maxRuns.'),
  economy: z.literal(true).optional().describe('Opt in to compact automatic plans, budget-aware parallelism and optional reviews. Reserve required stages within cumulative maxRuns. Adaptive routing may prefer fewer measured tokens; no price or token guarantee.'),
  failover: z.literal(true).optional().describe('Adaptive only: permit one fresh alternate for an engine that did not start or a verified unchanged read-only planner after a network/quota failure. Uses the same work allowance.'),
  routing: z.literal('adaptive').optional().describe('Choose among allowed installed engines using independence, same-work stage verification, load and comparable successful duration/token samples. Explicit assignments always win.'),
  preferredHarness: workHarnessSchema.optional(), model: z.string().regex(/^[\w./:@-]{1,128}$/).optional(),
  thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  automation: z.object({ allowFileWrites: z.boolean().default(false), allowDeclaredChecks: z.boolean().default(false) }).strict().default(() => ({ allowFileWrites: false, allowDeclaredChecks: false })),
  maxConcurrentTasks: z.number().int().min(1).max(4).default(2),
  maxRuns: z.number().int().min(1).max(100).default(12),
  maxWallTimeMs: z.number().int().min(1000).max(86400000).default(3600000),
}).strict().refine(value => !value.preferredHarness || value.allowedHarnesses.includes(value.preferredHarness), 'Preferred engine must be allowed')
  .refine(value => !value.routing || value.preferredHarness || !(value.model || value.thinking), 'Pin an engine before specifying model or thinking overrides with adaptive routing')
  .refine(value => !value.failover || value.routing === 'adaptive' && !value.preferredHarness && new Set(value.allowedHarnesses).size >= 2,
    'Failover requires adaptive routing and at least two distinct allowed engines');
export const workLocatorSchema = z.object({ artifactId: workIdSchema.optional(), location: text(2000) }).strict();
export const workCreateSchema = z.object({
  scopeKey: text(180), requestKey: text(200), title: text(200).optional(), goal: text(8000), plan: text(16000).optional(),
  constraints: z.array(text(2000)).max(64).default([]),
  materials: z.array(z.object({ title: text(200), content: text(16000) }).strict()).max(16).default([]),
  acceptanceConditions: z.array(workConditionSchema).min(1).max(64).optional(),
  planning: planningSchema.optional(), tasks: z.array(workTaskInputSchema).min(1).max(64).optional(),
  directDelivery: z.literal(true).optional().describe('First revision only: one implementation is the final delivery. Require exactly one writePath and a matching artifactPath; bind all other conditions to exact commands. No planning, peer review or adaptive routing.'),
  preferences: workPreferencesSchema.default(() => workPreferencesSchema.parse({})),
  decisions: z.array(z.object({ question: text(2000), answer: text(4000) }).strict()).max(64).default([]),
}).strict().refine(value => value.planning ? !value.tasks : !!(value.tasks && value.title && value.plan && value.acceptanceConditions),
  'Supply either planning without tasks, or explicit title, plan, tasks and acceptanceConditions')
  .refine(value => !value.preferences.recheckFixes || !!value.planning?.reviewHarness || value.tasks?.some(item => !!item.reviewHarness),
    'Select a reviewHarness before enabling correction rechecks')
  .refine(value => {
    if (!value.directDelivery) return true;
    const task = value.tasks?.[0], paths = task?.writePaths;
    return !value.planning && !value.preferences.routing && value.tasks?.length === 1 && task?.kind === 'implementation'
      && !task.reviewHarness && !task.dependsOn.length && paths?.length === 1
      && value.acceptanceConditions?.some(item => item.artifactPath === paths[0])
      && value.acceptanceConditions.every(item => item.artifactPath === paths[0] || !!item.command);
  }, 'Direct delivery needs one scoped implementation, one matching file check, only exact additional checks, no reviews or adaptive routing')
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 96000, 'Handoff exceeds 96 KiB');
export const workRevisionSchema = z.object({
  expectedRevision: z.number().int().positive(), requestKey: text(200), request: text(16000),
  plan: text(16000).optional(), constraints: z.array(text(2000)).max(64).optional(),
  acceptanceConditions: z.array(workConditionSchema).min(1).max(64).optional(),
  planning: planningSchema.optional(), tasks: z.array(workTaskInputSchema).min(1).max(64).optional(), preferences: workPreferencesSchema.optional(),
  affectedTaskIds: affectedTaskIds.optional().describe('Limit a completed, scoped work to these modules, their downstream consumers and overlapping writers. All delivery checks run again.'),
  preferencesOnly: z.object({ expectedVersion: z.number().int().nonnegative() }).strict().optional().describe('Update engine choices without scheduling execution. Use the current preferencesVersion (initially 0).'),
  locator: workLocatorSchema.optional(),
}).strict().refine(value => !(value.planning && value.tasks), 'Cannot submit planning and tasks together')
  .refine(value => !value.affectedTaskIds || !(value.tasks || value.planning || value.plan || value.constraints || value.acceptanceConditions || value.preferences),
    'A targeted revision can only include a request and an optional location')
  .refine(value => !value.preferencesOnly || !!value.preferences && !(value.tasks || value.planning || value.plan || value.constraints || value.acceptanceConditions || value.locator || value.affectedTaskIds),
    'A settings update cannot include requirement changes');
export const workDecisionAnswerSchema = z.object({ expectedRevision: z.number().int().positive(), requestKey: text(200), answer: text(4000) }).strict();
export const workResumeSchema = z.object({
  expectedRevision: z.number().int().positive(), requestKey: text(200), evidence: text(8000),
  taskIds: z.array(workItemIdSchema).min(1).max(64).refine(ids => new Set(ids).size === ids.length),
  expectedAttempts: z.record(workItemIdSchema, z.number().int().nonnegative()).optional()
    .describe('Selected task IDs mapped to the attempts observed in inspect_work. Required for uncertain outcomes.'),
  inspected: z.literal(true).optional().describe('Confirm the saved effects of every selected uncertain attempt have been inspected. This is not tool approval.'),
}).strict();
export type WorkResume = z.infer<typeof workResumeSchema>;

const reviewSchema = z.discriminatedUnion('verdict', [
  z.object({ verdict: z.literal('pass') }).strict(),
  z.object({ verdict: z.literal('changes_requested'), findings: z.array(text(1000)).min(1).max(8) }).strict(),
]);

/** Model proposals contain paths, never file contents or self-certified execution receipts. */
export const workReportProposalSchema = z.object({
  workId: workIdSchema, revision: z.number().int().positive(), taskId: workItemIdSchema,
  status: z.enum(['completed', 'blocked', 'failed']), summary: text(8000),
  modules: plannedModulesSchema.optional(),
  affectedTaskIds: affectedTaskIds.optional(),
  review: reviewSchema.optional(),
  artifacts: z.array(z.object({ path: artifactPathSchema, title: text(200), mediaType: artifactMediaSchema }).strict()).max(12).default([]),
  evidence: z.array(z.object({
    id: workItemIdSchema, conditionIds: z.array(workItemIdSchema).max(64).default([]), summary: text(2000), path: artifactPathSchema.optional(),
    command: z.object({ executable: text(4096), args: z.array(z.string().max(8192).refine(value => !value.includes('\0'))).max(64).default([]) }).strict().optional(),
  }).strict().refine(value => !!value.path !== !!value.command, 'Evidence needs one file or command')).max(24).default([]),
  questions: z.array(z.object({ key: workItemIdSchema, question: text(2000), options: z.array(text(500)).max(8).default([]), taskIds: z.array(workItemIdSchema).min(1).max(64), locator: workLocatorSchema.optional() }).strict()).max(16).default([]),
  failure: z.object({ fingerprint: text(200), reason: text(4000), resumeCondition: text(2000) }).strict().optional(),
}).strict();
export const workArtifactSnapshotSchema = z.object({ path: artifactPathSchema, title: text(200), mediaType: artifactMediaSchema, contentBase64: z.string().max(349528), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().min(0).max(262144) }).strict();
export const workEvidenceReceiptSchema = z.object({
  id: workItemIdSchema, conditionIds: z.array(workItemIdSchema).max(64), summary: text(2000), passed: z.boolean(),
  kind: z.enum(['file', 'command']), sha256: z.string().regex(/^[a-f0-9]{64}$/), path: artifactPathSchema.optional(),
  command: z.object({ executable: text(4096), args: z.array(z.string().max(8192)).max(64), exitCode: z.number().int().nullable(), output: z.string().max(16000) }).strict().optional(),
}).strict();
export const workResultSchema = workReportProposalSchema.omit({ artifacts: true, evidence: true }).extend({ artifacts: z.array(workArtifactSnapshotSchema).max(12), evidence: z.array(workEvidenceReceiptSchema).max(24) }).strict()
  .refine(value => value.artifacts.reduce((sum, item) => sum + item.bytes, 0) <= 524288, 'Artifact snapshots exceed 512 KiB');
export const workExecutionSchema = z.object({
  workId: workIdSchema, revision: z.number().int().positive(), taskId: workItemIdSchema, ownerSessionId: workIdSchema, executionId: workIdSchema,
  maxConcurrentTasks: z.number().int().min(1).max(4).default(1), parallel: z.boolean().default(false),
  baseCommit: gitObjectIdSchema.optional(), base: workspaceGitSnapshotSchema.optional(), inputs: z.array(workspaceGitSnapshotSchema).max(64).default([]),
  delivery: z.boolean().default(false), directDelivery: z.literal(true).optional(), repair: workspaceGitConflictSchema.optional(),
  reviewOnly: z.literal(true).optional(),
  planOnly: z.literal(true).optional(),
  allowFailover: z.literal(true).optional(),
  incrementalCandidates: affectedTaskIds.optional(),
  writePaths: z.array(plannedPath).max(maxPlannedModules * pathsPerModule).optional(),
  automation: z.object({ allowFileWrites: z.boolean(), allowDeclaredChecks: z.boolean() }).strict().optional(),
  declaredChecks: z.array(z.object({ executable: text(4096), args: z.array(z.string().max(8192)).max(64) }).strict()).max(64).default([]),
}).strict();
export type WorkCreate = z.infer<typeof workCreateSchema>;
export type WorkRevision = z.infer<typeof workRevisionSchema>;
export type WorkTaskInput = z.infer<typeof workTaskInputSchema>;
export type WorkPreferences = z.infer<typeof workPreferencesSchema>;
export type WorkFailover = {
  from: z.infer<typeof workHarnessSchema>; to: z.infer<typeof workHarnessSchema>;
  cause: 'network' | 'quota' | 'engine_unavailable'; safety: 'not_started' | 'unchanged_plan';
};
export type WorkRouteSignal = 'history' | 'load' | 'latency' | 'tokens';
export type WorkRouteSample = {
  harness: z.infer<typeof workHarnessSchema>; passed: number; attempts: number; active: number;
  measured: number; medianMs?: number; medianTokens?: number;
};
export type WorkRoute = {
  harness: z.infer<typeof workHarnessSchema>; kind: WorkTask['kind'];
  reason: 'assignment' | 'preference' | 'default' | 'available' | 'resume' | 'author' | 'independent' | 'failover' | 'isolation' | WorkRouteSignal;
  /** Frozen at dispatch. Never recompute a past decision using later receipts. */
  selection?: { by: WorkRouteSignal; candidates: WorkRouteSample[] };
  model?: string; thinking?: WorkPreferences['thinking'];
};
export type ScopedModule = WorkTaskInput & { writePaths: string[]; serializedAfter?: string[] };
export interface RevisionBase {
  revision: number; commitOid: string; treeOid: string; modules: ScopedModule[];
}
export type IncrementalExecution = Omit<RevisionBase, 'modules'> & {
  via: 'targeted' | 'planner'; requestedTaskIds: string[]; affectedTaskIds: string[]; reusedTaskIds: string[];
};
export type WorkResult = z.infer<typeof workResultSchema>;
export type WorkArtifact = Omit<z.infer<typeof workArtifactSnapshotSchema>, 'contentBase64'> & { id: string; workId: string; taskId: string; revision: number; createdAt: number; published?: boolean };
export type WorkEvidence = z.infer<typeof workEvidenceReceiptSchema> & { taskId: string; revision: number; createdAt: number; runId: string; treeOid?: string; manifestDigest?: string };
export type WorkTask = Omit<WorkTaskInput, 'kind'> & {
  kind: WorkTaskInput['kind'] | 'delivery' | 'repair' | 'planning'; ownerSessionId?: string; repair?: Record<string, unknown>; repairFor?: string;
  writePaths?: string[]; serializedAfter?: string[];
  route?: WorkRoute;
  failover?: WorkFailover & { scopeVersion: number };
  reviewFor?: string; integrationFor?: string;
  /** Server-created only. Rechecks review a correction, not the old writer. */
  recheckOf?: string;
  rework?: { rejectedTree: string; feedback: Array<{ reviewId: string; findings: string[] }> };
  handoff?: { summary: string; review?: WorkResult['review']; artifactIds: string[] };
  status: 'pending' | 'queued' | 'running' | 'verified' | 'blocked' | 'stalled' | 'reused'; attempts: number; runId?: string;
  lastFailure?: string; resumeCondition?: string; failureFingerprint?: string; diagnosis?: WorkDiagnosis; evidenceIds: string[];
};
export interface WorkDecision {
  id: string; key: string; revision: number; question: string; options: string[]; taskIds: string[];
  locator?: z.infer<typeof workLocatorSchema>; answer?: string; source?: string; answeredAt?: number;
  /** Created only by the Server, never accepted in a model's question or handoff. */
  acceptance?: {
    runId: string; treeOid: string; manifestDigest: string; conditionIds: string[];
    artifacts: Pick<WorkArtifact, 'id' | 'title' | 'path'>[];
  };
}
export interface Work {
  id: string; scopeKey: string; title: string; goal: string; plan: string; constraints: string[]; materials: WorkCreate['materials'];
  revision: number; revisions: Array<{ number: number; request: string; source: string; createdAt: number; locator?: z.infer<typeof workLocatorSchema> }>;
  acceptanceConditions: NonNullable<WorkCreate['acceptanceConditions']>; tasks: WorkTask[]; decisions: WorkDecision[];
  planning?: z.infer<typeof planningSchema> & { summary?: string; runId?: string; baseline?: RevisionBase; mergedSteps?: number };
  incremental?: IncrementalExecution;
  preferencesVersion?: number;
  artifacts: WorkArtifact[]; evidence: WorkEvidence[]; preferences: WorkPreferences;
  status: 'accepted' | 'running' | 'blocked' | 'stalled' | 'budget_exhausted' | 'completed';
  usage: { runs: number; wallTimeMs: number }; sessionId: string;
  base?: WorkspaceGitReceipt; initialBase?: WorkspaceGitReceipt; nextBaseCommit?: string;
  outputs?: Record<string, WorkspaceGitReceipt>; published?: WorkspaceGitReceipt;
  delivery?: { taskId: string; sourceTaskIds: string[]; direct?: true; treeOid?: string; manifestDigest?: string; runId?: string };
  acceptedAt: number; updatedAt: number; executedAt?: number; artifactReadyAt?: number; deliveredAt?: number;
  history: Array<{ id: string; at: number; kind: string; text: string; revision: number; source: string }>;
}
// These counters come from the Runner, never from a model's work report.
const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const workTokenUsageSchema = z.object({ inputTokens: tokenCount, outputTokens: tokenCount }).strict()
  .refine(value => Number.isSafeInteger(value.inputTokens + value.outputTokens));
export const workMetricsSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('runner') }).strict(),
  z.object({
    kind: z.literal('adapter'), adapterMs: z.number().int().nonnegative().max(86400000),
    promptBytes: z.number().int().nonnegative().max(131072), usage: workTokenUsageSchema.optional(),
  }).strict(),
]);
export type WorkMetrics = z.infer<typeof workMetricsSchema>;
export interface WorkRun {
  eventId: string; workId: string; revision: number; taskId: string; sessionId?: string; executionId?: string;
  reservedWallTimeMs?: number; output?: WorkspaceGitReceipt; status: 'queued' | 'running' | 'finished' | 'superseded';
  startedAt?: number; finishedAt?: number; resultDigest?: string; outcome?: string; route?: WorkRoute; verified?: boolean;
  reviewVerdict?: NonNullable<WorkResult['review']>['verdict'];
  metrics?: WorkMetrics; diagnosis?: WorkDiagnosis; failover?: WorkFailover;
}

export const workspaceToolSchemas = {
  handoff_work: workCreateSchema,
  inspect_work: z.object({ workId: workIdSchema.optional(), scopeKey: text(180).optional(), artifactId: workIdSchema.optional(), runId: workIdSchema.optional(), acknowledgeRevision: z.number().int().positive().optional() }).strict().refine(value => (!value.artifactId && !value.runId && !value.acknowledgeRevision) || !!value.workId, 'Select a work'),
  revise_work: workRevisionSchema.safeExtend({ workId: workIdSchema }),
  resolve_work_decision: workDecisionAnswerSchema.extend({ workId: workIdSchema, decisionId: workIdSchema }),
  resume_work: workResumeSchema.extend({ workId: workIdSchema }),
} as const;
export type WorkspaceToolName = keyof typeof workspaceToolSchemas;
export function workspaceToolVisible(principal: Principal, name: WorkspaceToolName) {
  const current = normalizePrincipal(principal);
  if (current.assist || current.bindingMode === 'none' || current.tools && !current.tools.includes(name)
    || current.workIds !== undefined && (name === 'handoff_work' || current.workIds.length === 0)
    || (current.authorizationExpiresAt ?? Infinity) <= Date.now() || (current.credentialExpiresAt ?? Infinity) <= Date.now()
    || current.devices?.length === 0 || current.projects?.length === 0 || current.projectGrants && !Object.entries(current.projectGrants).some(([deviceId, projects]) => projects.some(projectId => projectGranted(current, deviceId, projectId)))) return false;
  return current.scopes.includes(workspaceToolScopes[name]);
}
export const workspaceToolScopes: Record<WorkspaceToolName, 'read' | 'write'> = { handoff_work: 'write', inspect_work: 'read', revise_work: 'write', resolve_work_decision: 'write', resume_work: 'write' };
// Discovery describes caller inputs, not the object after server defaults are applied.
export const workspaceInputSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
export const workspaceToolDefinitions = Object.entries(workspaceToolSchemas).map(([name, schema]) => ({
  name, description: ({
    handoff_work: 'Submit scopeKey, requestKey, goal and planning:{} for read-only automatic decomposition, or omit planning and supply title, plan, tasks and acceptanceConditions. Bind checks to exact command and args or artifactPath. Missing checks require operator acceptance of the actual artifact. Accepted does not mean delivered.',
    inspect_work: 'Read only authorized works and their versioned plans, results, evidence and decisions. artifactId returns an immutable content snapshot. acknowledgeRevision explicitly records retrieval; HomeAgent does not claim a cloud push.',
    revise_work: 'Use expectedRevision. For a completed scoped work specify affectedTaskIds to rerun those modules and their dependents, then verify all conditions. Otherwise auto planning can select affected modules or replan; explicit tasks replace planning. Use preferencesOnly with expectedVersion and preferences to change engine settings without a run.',
    resolve_work_decision: 'Answer a specific product decision in this work and wake only affected modules. This cannot approve tools or confirm final operator acceptance.',
    resume_work: 'Resume only selected stalled modules with new evidence. When diagnosis.requiresInspection is true, first inspect saved effects, then supply inspected:true and expectedAttempts for all selected tasks. Exhausted budgets remain stopped.',
  } as Record<string, string>)[name]!,
  inputSchema: workspaceInputSchema(schema),
  annotations: { readOnlyHint: name === 'inspect_work', destructiveHint: name !== 'inspect_work', idempotentHint: true, openWorldHint: false },
}));
