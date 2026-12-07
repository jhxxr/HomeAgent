import { z } from 'zod';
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
}).strict();
export const workTaskInputSchema = z.object({
  id: workItemIdSchema.refine(value => !/^(?:__|peer_|integrate_)/.test(value), 'Module IDs starting with __, peer_ or integrate_ are reserved for generated stages'), title: text(200), instructions: text(8000),
  kind: z.enum(['implementation', 'review', 'integration', 'verification']).default('implementation'),
  dependsOn: z.array(workItemIdSchema).max(64).default([]), conditionIds: z.array(workItemIdSchema).max(64).default([]),
  harness: workHarnessSchema.optional(),
}).strict();
export const workPreferencesSchema = z.object({
  allowedHarnesses: z.array(workHarnessSchema).min(1).max(3).default(['codex', 'claude', 'pi']),
  preferredHarness: workHarnessSchema.optional(), model: z.string().regex(/^[\w./:@-]{1,128}$/).optional(),
  thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  automation: z.object({ allowFileWrites: z.boolean().default(false), allowDeclaredChecks: z.boolean().default(false) }).strict().default(() => ({ allowFileWrites: false, allowDeclaredChecks: false })),
  maxConcurrentTasks: z.number().int().min(1).max(4).default(2),
  maxRuns: z.number().int().min(1).max(100).default(12),
  maxWallTimeMs: z.number().int().min(1000).max(86400000).default(3600000),
}).strict().refine(value => !value.preferredHarness || value.allowedHarnesses.includes(value.preferredHarness), 'Preferred engine must be allowed');
export const workLocatorSchema = z.object({ artifactId: workIdSchema.optional(), location: text(2000) }).strict();
export const workCreateSchema = z.object({
  scopeKey: text(180), requestKey: text(200), title: text(200), goal: text(8000), plan: text(16000),
  constraints: z.array(text(2000)).max(64).default([]),
  materials: z.array(z.object({ title: text(200), content: text(16000) }).strict()).max(16).default([]),
  acceptanceConditions: z.array(workConditionSchema).min(1).max(64),
  tasks: z.array(workTaskInputSchema).min(1).max(64), preferences: workPreferencesSchema.default(() => workPreferencesSchema.parse({})),
  decisions: z.array(z.object({ question: text(2000), answer: text(4000) }).strict()).max(64).default([]),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 96000, 'Handoff exceeds 96 KiB');
export const workRevisionSchema = z.object({
  expectedRevision: z.number().int().positive(), requestKey: text(200), request: text(16000),
  plan: text(16000).optional(), constraints: z.array(text(2000)).max(64).optional(),
  acceptanceConditions: z.array(workConditionSchema).min(1).max(64).optional(),
  tasks: z.array(workTaskInputSchema).min(1).max(64).optional(), preferences: workPreferencesSchema.optional(),
  locator: workLocatorSchema.optional(),
}).strict();
export const workDecisionAnswerSchema = z.object({ expectedRevision: z.number().int().positive(), requestKey: text(200), answer: text(4000) }).strict();
export const workResumeSchema = z.object({ expectedRevision: z.number().int().positive(), requestKey: text(200), evidence: text(8000), taskIds: z.array(workItemIdSchema).min(1).max(64) }).strict();

/** Model proposals contain paths, never file contents or self-certified execution receipts. */
export const workReportProposalSchema = z.object({
  workId: workIdSchema, revision: z.number().int().positive(), taskId: workItemIdSchema,
  status: z.enum(['completed', 'blocked', 'failed']), summary: text(8000),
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
  delivery: z.boolean().default(false), repair: workspaceGitConflictSchema.optional(),
  automation: z.object({ allowFileWrites: z.boolean(), allowDeclaredChecks: z.boolean() }).strict().optional(),
  declaredChecks: z.array(z.object({ executable: text(4096), args: z.array(z.string().max(8192)).max(64) }).strict()).max(64).default([]),
}).strict();
export type WorkCreate = z.infer<typeof workCreateSchema>;
export type WorkRevision = z.infer<typeof workRevisionSchema>;
export type WorkTaskInput = z.infer<typeof workTaskInputSchema>;
export type WorkPreferences = z.infer<typeof workPreferencesSchema>;
export type WorkResult = z.infer<typeof workResultSchema>;
export type WorkArtifact = Omit<z.infer<typeof workArtifactSnapshotSchema>, 'contentBase64'> & { id: string; workId: string; taskId: string; revision: number; createdAt: number; published?: boolean };
export type WorkEvidence = z.infer<typeof workEvidenceReceiptSchema> & { taskId: string; revision: number; createdAt: number; runId: string; treeOid?: string; manifestDigest?: string };
export type WorkTask = Omit<WorkTaskInput, 'kind'> & { kind: WorkTaskInput['kind'] | 'delivery' | 'repair'; ownerSessionId?: string; repair?: Record<string, unknown>; repairFor?: string; status: 'pending' | 'queued' | 'running' | 'verified' | 'blocked' | 'stalled'; attempts: number; runId?: string; lastFailure?: string; resumeCondition?: string; failureFingerprint?: string; evidenceIds: string[] };
export interface WorkDecision { id: string; key: string; revision: number; question: string; options: string[]; taskIds: string[]; locator?: z.infer<typeof workLocatorSchema>; answer?: string; source?: string; answeredAt?: number }
export interface Work {
  id: string; scopeKey: string; title: string; goal: string; plan: string; constraints: string[]; materials: WorkCreate['materials'];
  revision: number; revisions: Array<{ number: number; request: string; source: string; createdAt: number; locator?: z.infer<typeof workLocatorSchema> }>;
  acceptanceConditions: WorkCreate['acceptanceConditions']; tasks: WorkTask[]; decisions: WorkDecision[];
  artifacts: WorkArtifact[]; evidence: WorkEvidence[]; preferences: WorkPreferences;
  status: 'accepted' | 'running' | 'blocked' | 'stalled' | 'budget_exhausted' | 'completed';
  usage: { runs: number; wallTimeMs: number }; sessionId: string;
  base?: WorkspaceGitReceipt; initialBase?: WorkspaceGitReceipt; nextBaseCommit?: string;
  outputs?: Record<string, WorkspaceGitReceipt>; published?: WorkspaceGitReceipt;
  delivery?: { taskId: string; sourceTaskIds: string[]; treeOid?: string; manifestDigest?: string };
  acceptedAt: number; updatedAt: number; executedAt?: number; artifactReadyAt?: number; deliveredAt?: number;
  history: Array<{ id: string; at: number; kind: string; text: string; revision: number; source: string }>;
}
export interface WorkRun { eventId: string; workId: string; revision: number; taskId: string; sessionId?: string; executionId?: string; reservedWallTimeMs?: number; output?: WorkspaceGitReceipt; status: 'queued' | 'running' | 'finished' | 'superseded'; startedAt?: number; finishedAt?: number; resultDigest?: string; outcome?: string }

export const workspaceToolSchemas = {
  handoff_work: workCreateSchema,
  inspect_work: z.object({ workId: workIdSchema.optional(), scopeKey: text(180).optional(), artifactId: workIdSchema.optional(), runId: workIdSchema.optional(), acknowledgeRevision: z.number().int().positive().optional() }).strict().refine(value => (!value.artifactId && !value.runId && !value.acknowledgeRevision) || !!value.workId, 'Select a work'),
  revise_work: workRevisionSchema.extend({ workId: workIdSchema }),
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
export const workspaceToolDefinitions = Object.entries(workspaceToolSchemas).map(([name, schema]) => ({
  name, description: ({
    handoff_work: 'Persist a complete plan, constraints, decisions, modules and acceptance conditions as one durable work. requestKey makes retries idempotent. Accepted does not mean executed or delivered.',
    inspect_work: 'Read only authorized works and their versioned plans, results, evidence and decisions. artifactId returns an immutable content snapshot. acknowledgeRevision explicitly records retrieval; HomeAgent does not claim a cloud push.',
    revise_work: 'Continue the same work with an explicit requirement revision and optional artifact location. Previous artifacts remain readable. expectedRevision prevents lost updates.',
    resolve_work_decision: 'Answer a specific product decision in this work and wake only affected modules. This cannot approve a tool or weaken execution permissions.',
    resume_work: 'Wake stalled modules when new evidence or a specific repair approach is available. A changed evidence record is required; exhausted execution budgets remain stopped.',
  } as Record<string, string>)[name]!,
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
  annotations: { readOnlyHint: name === 'inspect_work', destructiveHint: name !== 'inspect_work', idempotentHint: true, openWorldHint: false },
}));
