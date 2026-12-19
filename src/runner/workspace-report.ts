import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, lstat, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../shared/protocol.js';
import { approvalDigest } from '../shared/approval-digest.js';
import { workReportProposalSchema, workResultSchema, type WorkResult } from '../shared/workspace.js';
import type { RunExecute } from '../shared/protocol-v2.js';
import { leadingJsonObject } from './harnesses/types.js';
import type { WorkspaceGitView } from './harnesses/workspace-git.js';
import type { ProjectConfig, RunnerConfig } from './config.js';
import { Policy } from './policy.js';
import { Processes } from './processes.js';

export type WorkProposal = ReturnType<typeof workReportProposalSchema.parse>;
export interface VerificationSource { input: WorkspaceGitView; fingerprint: () => Promise<{ treeOid: string }> }
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const stableJson = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
interface Checkpoint {
  executionId: string; proposal: WorkProposal; artifacts: WorkResult['artifacts']; evidence: WorkResult['evidence'];
  worktreePath: string; inputDigest: string; treeOid: string; completed: boolean; invalidated?: string;
  pending?: { id: string; digest: string; phase: 'approval' | 'admitting' | 'started'; timeoutMs: number; jobId?: string };
}
function checkpointPath(config: RunnerConfig, frame: RunExecute) { return path.join(config.stateDir, 'work-verifications', frame.work!.executionId, 'checkpoint.json'); }
function inputDigest(frame: RunExecute, source: VerificationSource) {
  return sha(stableJson({ input: source.input, inputs: frame.work!.inputs, repair: frame.work!.repair ?? null, writePaths: frame.work!.writePaths }));
}
async function readCheckpoint(config: RunnerConfig, frame: RunExecute): Promise<Checkpoint | undefined> {
  const file = checkpointPath(config, frame);
  const stat = await lstat(file).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1500000) throw new AppError('verification_checkpoint', 'Verification checkpoint is unsafe', 409);
  const raw = JSON.parse(await readFile(file, 'utf8')) as Checkpoint;
  const result = workResultSchema.parse({ ...workReportProposalSchema.parse(raw.proposal), artifacts: raw.artifacts, evidence: raw.evidence });
  if (raw.executionId !== frame.work!.executionId || result.workId !== frame.work!.workId || result.revision !== frame.work!.revision || result.taskId !== frame.work!.taskId
    || typeof raw.worktreePath !== 'string' || !/^[a-f0-9]{64}$/.test(raw.inputDigest) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(raw.treeOid) || typeof raw.completed !== 'boolean'
    || raw.pending && (!['approval', 'admitting', 'started'].includes(raw.pending.phase) || !/^[a-f0-9]{64}$/.test(raw.pending.digest) || !raw.proposal.evidence.some(item => item.id === raw.pending!.id))) {
    throw new AppError('verification_checkpoint', 'Verification checkpoint belongs to another execution or lacks a source binding', 409);
  }
  return { ...raw, proposal: workReportProposalSchema.parse(raw.proposal), artifacts: result.artifacts, evidence: result.evidence };
}
async function saveCheckpoint(config: RunnerConfig, frame: RunExecute, checkpoint: Checkpoint) {
  const file = checkpointPath(config, frame), directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError('verification_checkpoint', 'Verification checkpoint directory is unsafe', 409);
  const temporary = `${file}.${randomUUID()}.tmp`, handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(checkpoint)); await handle.sync(); await handle.close(); await rename(temporary, file);
  } catch (error) { await handle.close().catch(() => {}); await unlink(temporary).catch(() => {}); throw error; }
}
async function assertSource(frame: RunExecute, source: VerificationSource, checkpoint: Checkpoint) {
  if (checkpoint.invalidated || checkpoint.inputDigest !== inputDigest(frame, source) || checkpoint.treeOid !== (await source.fingerprint()).treeOid) {
    throw new AppError('verification_stale', checkpoint.invalidated ?? 'The complete allowed source tree or immutable input manifest changed while verification was frozen. Saved receipts remain available for inspection; start a new inspected execution.', 409);
  }
}
export function parseWorkProposal(text: string): WorkProposal {
  const trimmed = text.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  const value = leadingJsonObject(trimmed);
  if (!value || typeof value !== 'object' || !('homeagentWork' in value)) throw new AppError('work_report_missing', 'Finish with the requested structured homeagentWork report; a chat summary cannot complete saved work', 409);
  const parsed = workReportProposalSchema.safeParse((value as { homeagentWork: unknown }).homeagentWork);
  if (!parsed.success) throw new AppError('work_report_invalid', 'Invalid structured homeagentWork report; check field names, evidence and artifact paths', 409);
  return parsed.data;
}
/** Only an exact cold approval resumes a frozen proposal, without another model turn. */
export async function frozenWorkProposal(config: RunnerConfig, frame: RunExecute, worktreePath: string, source?: VerificationSource): Promise<WorkProposal | undefined> {
  if (!frame.work || !frame.oneShotApprovedDigest) return;
  const checkpoint = await readCheckpoint(config, frame);
  if (!checkpoint) return;
  if (!source || checkpoint.worktreePath !== worktreePath || checkpoint.pending?.phase !== 'approval'
    || checkpoint.pending.digest !== frame.oneShotApprovedDigest.cmdDigest || frame.oneShotApprovedDigest.expiresAt <= Date.now() || checkpoint.completed) {
    throw new AppError('verification_checkpoint', 'Approval does not match the exact frozen verification command', 409);
  }
  await assertSource(frame, source, checkpoint);
  return checkpoint.proposal;
}

/** Receipts bind to the full allowed tree; final artifact bytes are captured after actual checks. */
export async function collectWorkResult(options: {
  frame: RunExecute; proposal: WorkProposal; config: RunnerConfig; policy: Policy; project: ProjectConfig; source: VerificationSource;
  signal: AbortSignal; authorize: () => unknown;
  permission: (name: string, args: Record<string, unknown>) => Promise<'allow' | 'deny' | 'defer'>;
}): Promise<{ result: WorkResult; treeOid: string }> {
  const { frame, proposal, policy, project, signal, authorize, source } = options;
  if (!frame.work || proposal.workId !== frame.work.workId || proposal.revision !== frame.work.revision || proposal.taskId !== frame.work.taskId
    || source.input.manifest.workId !== frame.work.workId || source.input.manifest.revision !== frame.work.revision) throw new AppError('work_report_binding', 'Work report or source identity differs from the assigned module', 409);
  if (new Set(proposal.evidence.map(item => item.id)).size !== proposal.evidence.length || new Set(proposal.artifacts.map(item => item.path)).size !== proposal.artifacts.length) throw new AppError('work_report_references', 'Evidence IDs and artifact paths must be unique within a report', 409);
  if (frame.work.planOnly) {
    const candidates = frame.work.incrementalCandidates;
    if (!frame.readOnly || frame.work.taskId !== '__plan' || source.input.manifest.kind !== 'base' || proposal.review
      || proposal.artifacts.length || proposal.evidence.length || !!proposal.modules && !!proposal.affectedTaskIds
      || proposal.affectedTaskIds?.some(id => !candidates?.includes(id))
      || !!(proposal.modules || proposal.affectedTaskIds) !== (proposal.status === 'completed')) {
      throw new AppError('planning_binding', 'Planning returns modules or a blocker, never execution evidence or a verdict', 409);
    }
    signal.throwIfAborted(); authorize();
    for (const name of new Set(proposal.modules?.flatMap(item => item.writePaths))) {
      signal.throwIfAborted(); authorize(); await policy.resolve(project, name, true);
    }
    // There are no commands, approvals or artifact bytes to checkpoint. The
    // trusted output capture rechecks this fingerprint before returning it.
    const { treeOid } = await source.fingerprint();
    signal.throwIfAborted(); authorize();
    if (treeOid !== source.input.treeOid) throw new AppError('planning_mutation', 'The read-only planner changed its input', 409);
    return { result: workResultSchema.parse(proposal), treeOid };
  } else if (proposal.modules || proposal.affectedTaskIds) throw new AppError('planning_binding', 'Only a read-only planner can propose modules', 409);
  signal.throwIfAborted(); authorize();
  let checkpoint = await readCheckpoint(options.config, frame);
  if (checkpoint && (stableJson(checkpoint.proposal) !== stableJson(proposal) || checkpoint.worktreePath !== project.root)) throw new AppError('verification_checkpoint', 'This admitted execution already has a different frozen verification proposal', 409);
  if (checkpoint) await assertSource(frame, source, checkpoint);
  else {
    checkpoint = { executionId: frame.work.executionId, proposal, artifacts: [], evidence: [], worktreePath: project.root, inputDigest: inputDigest(frame, source), treeOid: (await source.fingerprint()).treeOid, completed: false };
    await saveCheckpoint(options.config, frame, checkpoint);
  }
  const evidence = checkpoint.evidence;
  let processes: Processes | undefined;
  try {
    // Commands run first. A generated artifact is captured only once its checks have settled.
    for (const item of proposal.evidence.filter(item => item.command)) {
      signal.throwIfAborted(); authorize();
      if (evidence.some(saved => saved.id === item.id)) continue;
      if (frame.readOnly || !frame.principal.scopes.includes('execute') || project.readOnly) throw new AppError('verification_forbidden', 'This work scope cannot execute verification commands', 403);
      const command = item.command!, args = { executable: command.executable, args: command.args, cwd: project.root };
      const digest = approvalDigest('run_command', args, project.root);
      if (checkpoint.pending && (checkpoint.pending.id !== item.id || checkpoint.pending.digest !== digest)) throw new AppError('verification_checkpoint', 'Pending command does not match its durable execution record', 409);
      checkpoint.pending ??= { id: item.id, digest, phase: 'approval', timeoutMs: Math.max(1000, Math.min(60000, frame.timeoutMs)) };
      if (checkpoint.pending.phase === 'approval') {
        await saveCheckpoint(options.config, frame, checkpoint);
        const decision = await options.permission('run_command', args);
        if (decision !== 'allow') throw new AppError(decision === 'defer' ? 'verification_deferred' : 'verification_denied', 'Verification command awaits its exact immutable tool approval', 409);
        signal.throwIfAborted(); authorize(); await assertSource(frame, source, checkpoint);
        // Persist uncertainty before admission. A crash in this window must never blindly run again.
        checkpoint.pending.phase = 'admitting'; await saveCheckpoint(options.config, frame, checkpoint);
        processes ??= new Processes({ ...options.config, stateDir: path.dirname(checkpointPath(options.config, frame)) }, policy);
        const job = await processes.start(project, frame.principal.id, { ...args, timeoutMs: checkpoint.pending.timeoutMs, idempotencyKey: `${frame.work.executionId}:${item.id}` }, signal, frame.principal, { suppressRuntimeFailure: true });
        checkpoint.pending.jobId = job.id; checkpoint.pending.phase = 'started'; await saveCheckpoint(options.config, frame, checkpoint);
      } else if (checkpoint.pending.phase === 'admitting' || !checkpoint.pending.jobId) {
        throw new AppError('verification_uncertain', 'A verification command was admitted but its outcome is uncertain. Inspect its saved job and worktree; it will not be executed again.', 409);
      }
      processes ??= new Processes({ ...options.config, stateDir: path.dirname(checkpointPath(options.config, frame)) }, policy);
      let receipt = await processes.wait(frame.principal.id, project.id, { processId: checkpoint.pending.jobId!, length: 16000, waitMs: 1000, until: 'finished' }, signal);
      while (!receipt.finished) {
        signal.throwIfAborted(); authorize();
        receipt = await processes.wait(frame.principal.id, project.id, { processId: checkpoint.pending.jobId!, length: 16000, waitMs: 1000, until: 'finished' }, signal);
      }
      authorize(); signal.throwIfAborted();
      const output = String(receipt.output ?? '').slice(0, 16000), exitCode = receipt.exitCode ?? null;
      const earlierChecks = evidence.some(saved => saved.kind === 'command' && saved.passed), beforeTree = checkpoint.treeOid;
      evidence.push({ id: item.id, conditionIds: item.conditionIds, summary: item.summary, kind: 'command', passed: exitCode === 0 && receipt.state === 'exited', sha256: sha(output), command: { ...command, exitCode, output } });
      checkpoint.treeOid = (await source.fingerprint()).treeOid; checkpoint.pending = undefined;
      if (earlierChecks && checkpoint.treeOid !== beforeTree) {
        checkpoint.invalidated = 'A later verification command changed the allowed source tree after earlier checks passed. Their receipts were preserved; inspect the generated files and run a new verification execution. Write check logs to stdout or private verification state to keep source checks stable.';
      }
      await saveCheckpoint(options.config, frame, checkpoint);
      if (checkpoint.invalidated) throw new AppError('verification_stale', checkpoint.invalidated, 409);
    }
    const snapshots: WorkResult['artifacts'] = [];
    let bytes = 0;
    const capture = async (name: string, title: string, mediaType: WorkResult['artifacts'][number]['mediaType']) => {
      const existing = snapshots.find(item => item.path === name); if (existing) return existing;
      signal.throwIfAborted(); authorize();
      const filename = await policy.resolve(project, name), handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.nlink > 1 || before.size > 262144 || bytes + before.size > 524288) throw new AppError('artifact_limit', 'Artifacts must be ordinary files of at most 256 KiB each and 512 KiB per report', 409);
        const buffer = Buffer.alloc(Math.min(262144, 524288 - bytes) + 1);
        let length = 0;
        while (length < buffer.length) {
          signal.throwIfAborted(); authorize();
          const read = await handle.read(buffer, length, Math.min(65536, buffer.length - length), length);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        if (length > 262144 || bytes + length > 524288) throw new AppError('artifact_limit', 'Artifact grew beyond the snapshot byte limit', 409);
        const content = buffer.subarray(0, length), after = await handle.stat();
        await policy.resolve(project, name);
        const current = await lstat(filename);
        authorize(); signal.throwIfAborted();
        if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino
          || current.dev !== after.dev || current.ino !== after.ino || before.size !== after.size || current.size !== after.size
          || before.mtimeMs !== after.mtimeMs || current.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ctimeMs !== after.ctimeMs
          || content.length !== after.size || after.nlink !== 1) throw new AppError('artifact_changed', 'Artifact changed while it was captured; inspect it before retrying', 409);
        bytes += content.length;
        const snapshot = { path: name, title, mediaType, contentBase64: content.toString('base64'), sha256: sha(content), bytes: content.length };
        const saved = checkpoint!.artifacts.find(item => item.path === name);
        if (saved && saved.sha256 !== snapshot.sha256) throw new AppError('verification_stale', 'A captured artifact changed after verification', 409);
        snapshots.push(snapshot); return snapshot;
      } finally { await handle.close(); }
    };
    for (const item of proposal.artifacts) await capture(item.path, item.title, item.mediaType);
    for (const item of proposal.evidence) if (item.path) {
      const snapshot = await capture(item.path, item.path, 'text/plain');
      if (!evidence.some(saved => saved.id === item.id)) evidence.push({ id: item.id, conditionIds: item.conditionIds, summary: item.summary, kind: 'file', path: item.path, sha256: snapshot.sha256, passed: snapshot.bytes > 0 });
    }
    // Capture and output publication both must still match the tree the checks observed.
    await assertSource(frame, source, checkpoint); signal.throwIfAborted(); authorize();
    checkpoint.artifacts = snapshots; checkpoint.completed = true; await saveCheckpoint(options.config, frame, checkpoint);
    return { result: workResultSchema.parse({ ...proposal, artifacts: snapshots, evidence }), treeOid: checkpoint.treeOid };
  } finally { await processes?.close(); }
}
