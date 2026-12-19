import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AppError } from '../shared/protocol.js';
import { withinPlannedWrites } from '../shared/workspace-git.js';
import { workTokenUsageSchema } from '../shared/workspace.js';
import { adapterFailureSchema, workDiagnosis, workFailureFromError, type AdapterFailure } from '../shared/workspace-failure.js';
import type { BridgeAction, InstalledHarnessInfo, RunBridgeResponse, RunExecute, RunFinished, RunnerToServerMsg } from '../shared/protocol-v2.js';
import { approvalDigest } from '../shared/approval-digest.js';
import type { FilesystemPolicy } from '../shared/effective-permissions.js';
import { inside, type ProjectConfig, type RunnerConfig } from './config.js';
import { runHarnessTurn, resolveInstalledHarnesses } from './harnesses/index.js';
import { listHarnessModels } from './harnesses/resolve-cli.js';
import type { HarnessTurnOptions } from './harnesses/types.js';
import { harnessModel, leadingJsonObject } from './harnesses/types.js';
import { createLocalIpc } from './harnesses/local-ipc.js';
import { prepareWorktree } from './harnesses/worktree-manager.js';
import { buildTurnPrompt, truncateUtf8 as truncate } from './harnesses/turn-context.js';
import { ensureSharedMemory, localNotesFingerprint, readSharedMemory, writeSharedMemory, recordRecentAlert, SHARED_MEMORY_FILES } from './harnesses/shared-memory.js';
import { runLocalGit, withLocalGitSession } from './harnesses/local-git-process.js';
import { Policy } from './policy.js';
import { collectWorkResult, frozenWorkProposal, parseWorkProposal, type VerificationSource } from './workspace-report.js';
import { allowWorkspaceAutomation } from './workspace-automation.js';
import { captureWorkspaceOutput, composeWorkspaceOutputs, fingerprintWorkspaceTree, pinWorkspaceBase, resolveWorkspaceConflict, type WorkspaceGitBase, type WorkspaceGitConflict, type WorkspaceGitTaskOutput, type WorkspaceGitView, type WorkspaceInputChange } from './harnesses/workspace-git.js';

// Only the operator starting this Runner can allow Claude to use its user
// authentication settings. Never inherit this mode from a task or CLI prompt.
const claudeSafeUserAtStartup = process.env.HOMEAGENT_RUNNER_CLAUDE_SAFE_USER_SETTINGS === '1';
type DiscoverHarnesses = () => Promise<InstalledHarnessInfo[]>;
// The default discovery is process-cached; injected functions have isolated entries.
const discovered = new WeakMap<DiscoverHarnesses, Promise<InstalledHarnessInfo[]>>();
// Discovery reuses these metadata objects across Runner connections. Cache the
// in-flight query too, so concurrent hellos never probe the same CLI twice.
const modelLists = new WeakMap<InstalledHarnessInfo, ReturnType<typeof listHarnessModels>>();
// Discovery is cached. Only a positively missing local launch target, not
// permission errors or a provider's free-form error, proves no CLI started.
async function missingExecutable(info: InstalledHarnessInfo) {
  const filename = info.nodeScriptPath ?? info.executablePath;
  if (!path.isAbsolute(filename)) return false;
  try { await access(filename); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}
type WorkspacePhase = 'pin' | 'compose' | 'worktree' | 'memory' | 'fingerprint' | 'verify' | 'capture';
export interface HarnessRuntimeOptions {
  harnesses?: InstalledHarnessInfo[];
  discover?: DiscoverHarnesses;
  runTurn?: (options: HarnessTurnOptions) => Promise<{ vendorSessionId: string; finalText: string; deferred: boolean; model?: string }>;
  /** Local diagnostics only. Verification time excludes nested fingerprint scans. */
  onWorkspaceTiming?: (eventId: string, phase: WorkspacePhase, elapsedMs: number) => void;
}
interface Reply { resolve: (value: { ok: boolean; decision?: 'allow' | 'deny' | 'defer'; message?: string }) => void; timer: NodeJS.Timeout; eventId: string }

/** Source development uses the same bridge through the installed tsx loader. */
export function localBridgeLaunch(): { bridgeScriptPath: string; bridgeArgs: string[] } {
  const source = import.meta.url.endsWith('.ts');
  const bridgeScriptPath = fileURLToPath(new URL(source ? './harnesses/ha-local-bridge.ts' : './harnesses/ha-local-bridge.js', import.meta.url));
  return { bridgeScriptPath, bridgeArgs: source ? ['--import', import.meta.resolve('tsx'), bridgeScriptPath] : [bridgeScriptPath] };
}

type AuthorizedHarnessProject = ProjectConfig & { filesystemPolicy?: FilesystemPolicy };

/** Native mode bypasses the CLI gate, so admission must cover every write grant. */
export function assertNativeFullAccessPolicy(frame: RunExecute, project: AuthorizedHarnessProject) {
  // Policy.project() intersects path access with machineAccess. Native trust is
  // separately local; eligibility still requires device-wide configured scope.
  const configuredScope = project.filesystemPolicy?.configuredScope ?? project.filesystemScope;
  if (frame.access !== 'native_full' || frame.readOnly || frame.maintenance || frame.oneShotApprovedDigest
    || frame.principal.assist || frame.principal.runtimeWorktreeOnly || project.requireLinkedWorktree
    || project.id !== frame.projectSlug || project.readOnly || configuredScope !== 'device'
    || project.commandMode !== 'unrestricted' || frame.principal.unrestrictedExecution !== true
    || !(['read', 'write', 'execute', 'git'] as const).every(scope => frame.principal.scopes.includes(scope))
    || !project.allowGitWrite || !project.allowGitNetwork || !project.allowGitPush) {
    throw new AppError('native_full_unavailable', 'Native full access is unavailable for the current project and turn permissions', 403);
  }
}

/** Owns local bridge lifetimes. No CLI process, socket or pending call survives a run. */
export class HarnessRuntime {
  private replies = new Map<string, Reply>();
  constructor(private config: RunnerConfig, private authorize: (frame: RunExecute) => AuthorizedHarnessProject, private options: HarnessRuntimeOptions = {}) {}
  async installed() {
    if (this.options.harnesses != null) return this.options.harnesses;
    const discover = this.options.discover ?? resolveInstalledHarnesses;
    let pending = discovered.get(discover);
    if (!pending) {
      pending = Promise.resolve(discover());
      discovered.set(discover, pending);
    }
    try { return await pending; } catch (error) {
      if (discovered.get(discover) === pending) discovered.delete(discover);
      throw error;
    }
  }
  async listModels(kind: InstalledHarnessInfo['kind'], installed?: InstalledHarnessInfo[]) {
    try {
      const info = (installed ?? await this.installed()).find(item => item.kind === kind);
      if (!info) return [];
      let pending = modelLists.get(info);
      if (!pending) {
        pending = listHarnessModels(info, kind);
        modelLists.set(info, pending);
      }
      return await pending;
    } catch { return []; }
  }
  respond(message: RunBridgeResponse) {
    const pending = this.replies.get(message.requestId);
    if (pending) { clearTimeout(pending.timer); this.replies.delete(message.requestId); pending.resolve({ ok: message.ok, ...(message.decision ? { decision: message.decision } : {}), ...(message.message ? { message: message.message } : {}) }); }
  }
  private request(frame: RunExecute, action: BridgeAction, send: (frame: RunnerToServerMsg) => void) {
    return new Promise<{ ok: boolean; decision?: 'allow' | 'deny' | 'defer'; message?: string }>(resolve => {
      const requestId = randomUUID();
      const timer = setTimeout(() => { this.replies.delete(requestId); resolve({ ok: false, decision: 'defer', message: 'Control-plane bridge response timed out' }); }, 60000).unref();
      this.replies.set(requestId, { resolve, timer, eventId: frame.eventId });
      send({ type: 'run.bridge_request', requestId, eventId: frame.eventId, sessionId: frame.sessionId, scopeKey: frame.scopeKey, action });
    });
  }
  async execute(frame: RunExecute, send: (message: RunnerToServerMsg) => void, signal: AbortSignal, reportModel = false, nativeFullAccessAdmitted = false, reports: { metrics?: boolean; failures?: boolean } = {}): Promise<RunFinished> {
    const nativeFullAccess = frame.access === 'native_full';
    const authorize = () => {
      const project = this.authorize(frame);
      if (nativeFullAccess) {
        if (!nativeFullAccessAdmitted) throw new AppError('native_full_unavailable', 'Native full access requires Runner admission', 403);
        assertNativeFullAccessPolicy(frame, project);
      }
      return project;
    };
    let vendorId = frame.vendorSessionId, finalText = '', deferred = false, currentModel: string | undefined;
    const base: Pick<RunFinished, 'type' | 'eventId' | 'sessionId' | 'workMetrics'> = { type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId };
    if (frame.work && reports.metrics) base.workMetrics = { kind: 'runner' };
    let adapterFailure: AdapterFailure | undefined;
    const recovery = frame.work?.allowFailover && reports.metrics && reports.failures && !frame.work.delivery
      && !frame.work.reviewOnly && !frame.work.repair && !frame.vendorSessionId && !frame.worktreePath
      && !frame.oneShotApprovedDigest && !frame.maintenance && frame.access === 'worktree';
    let verifyPlanner: (() => Promise<boolean>) | undefined, nonReadRequested = false;
    const runAdapter = async (turn: HarnessTurnOptions) => {
      const run = this.options.runTurn ?? runHarnessTurn;
      if (!frame.work) return run(turn);
      let usage: { inputTokens: number; outputTokens: number } | undefined;
      let category: AdapterFailure | undefined;
      const start = performance.now();
      let settled = false;
      try {
        const result = await run({
          ...turn,
          onFailureCategory: value => { category = adapterFailureSchema.safeParse(value).data; },
          onUsage: !base.workMetrics ? undefined : snapshot => {
            // Samples are cumulative, with cached input already included.
            // Never include provider details or partial counts on interruption.
            usage = workTokenUsageSchema.safeParse({ inputTokens: snapshot?.inputTokens, outputTokens: snapshot?.outputTokens }).data;
          },
        });
        settled = !result.deferred && !turn.wasDeferredRef.deferred;
        return result;
      } catch (error) {
        // A recovered provider error must not taint later report validation.
        adapterFailure = category;
        throw error;
      } finally {
        if (base.workMetrics) base.workMetrics = { kind: 'adapter', adapterMs: Math.round(performance.now() - start),
          promptBytes: Buffer.byteLength(turn.prompt), ...(settled && usage ? { usage } : {}) };
      }
    };
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timeout = setTimeout(() => controller.abort(new AppError('run_timeout', 'CLI time limit exceeded', 408)), frame.timeoutMs).unref();
    let bridge: Awaited<ReturnType<typeof createLocalIpc>> | undefined;
    let fingerprintMs = 0;
    const timed = async <T>(phase: WorkspacePhase, run: () => Promise<T>) => {
      if (!this.options.onWorkspaceTiming || !frame.work) return run();
      const start = performance.now(), previous = fingerprintMs;
      try { return await run(); }
      finally {
        const elapsed = performance.now() - start;
        if (phase === 'fingerprint') fingerprintMs += elapsed;
        try { this.options.onWorkspaceTiming(frame.eventId, phase, phase === 'verify' ? elapsed - (fingerprintMs - previous) : elapsed); }
        catch { /* Local diagnostics cannot change a run's outcome. */ }
      }
    };
    try {
      controller.signal.throwIfAborted();
      const project = authorize();
      const info = (await this.installed()).find(item => item.kind === frame.harness);
      if (recovery && (!info || await missingExecutable(info))) {
        controller.signal.throwIfAborted(); authorize();
        return { ...base, outcome: 'failed', finalText: '', error: workDiagnosis('engine_unavailable').title,
          workFailure: 'engine_unavailable', workRetrySafety: 'not_started' };
      }
      if (!info) throw new AppError('harness_unavailable', `The Runner does not have ${frame.harness} installed`, 409);
      controller.signal.throwIfAborted();
      const review = frame.work?.reviewOnly === true, planning = frame.work?.planOnly === true;
      if (frame.work?.directDelivery && (!frame.work.delivery || frame.work.revision !== 1 || frame.work.repair || frame.work.inputs.length
        || frame.work.writePaths?.length !== 1 || frame.readOnly || frame.maintenance)) {
        throw new AppError('direct_delivery_binding', 'Direct delivery requires one scoped file and no other inputs', 409);
      }
      if (frame.work && ((frame.work.taskId === '__plan') !== planning || (planning || review) && (
        !frame.readOnly || frame.work.delivery || frame.work.repair || frame.work.writePaths || frame.work.automation
        || frame.work.declaredChecks.length || frame.oneShotApprovedDigest || frame.work.inputs.length !== (planning ? 0 : 1)
        || review && !frame.work.taskId.startsWith('peer_')))) {
        throw new AppError('observer_binding', 'Planning and peer review require the assigned immutable input and a read-only CLI without automation or approvals', 403);
      }
      const writePaths = planning || review ? [] : frame.work?.writePaths;
      const authorizeGit = () => {
        const current = authorize();
        // Only trusted Runner plumbing may create the isolated checkout and attest an unchanged observer tree.
        if (!frame.work || frame.work.ownerSessionId !== frame.sessionId || !frame.useIsolatedWorktree || (frame.access ?? 'worktree') !== 'worktree'
          || frame.readOnly && !review && !planning || current.readOnly || !frame.principal.scopes.includes('git') || !frame.principal.scopes.includes('write') || !current.allowGitWrite) {
          throw new AppError('workspace_binding', 'Workspace execution requires the current isolated task owner and Git/write grants', 403);
        }
        return current;
      };
      // Close the preparation supervisor before handing control to any CLI.
      const prepared = await withLocalGitSession(async () => {
        let workBase: WorkspaceGitBase | undefined, workInput: WorkspaceGitView | undefined, repair: WorkspaceGitConflict | undefined;
        let inputChanges: WorkspaceInputChange[] | undefined;
        const work = frame.work;
        if (work) {
          authorizeGit();
          const primaryGit = { project, policy: new Policy(this.config), authorize: authorizeGit, signal: controller.signal };
          workBase = await timed('pin', () => pinWorkspaceBase({ ...primaryGit, workId: work.workId, revision: work.revision, baseCommit: work.baseCommit, expectedBase: work.base as WorkspaceGitBase | undefined }));
          workInput = workBase;
          if (work.inputs.length || work.repair) {
            const composed = await timed('compose', () => composeWorkspaceOutputs({ ...primaryGit, base: workBase!, outputs: work.inputs as WorkspaceGitTaskOutput[] }));
            if (composed.status === 'conflict') {
              if (!work.repair) return { conflict: composed.conflict };
              // The helper revalidates the exact source closure again before publishing a repair.
              const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
              if (canonical(composed.conflict) !== canonical(work.repair)) throw new AppError('work_conflict_binding', 'Repair does not match the current immutable input conflict', 409);
              repair = composed.conflict;
            } else {
              if (work.repair) throw new AppError('work_conflict_binding', 'Assigned repair has no matching composition conflict', 409);
              workInput = composed.snapshot;
              inputChanges = composed.changes;
            }
          }
        }
        const worktree = await timed('worktree', () => prepareWorktree({ projectRoot: project.root, stateDir: this.config.stateDir, sessionId: work?.ownerSessionId ?? frame.sessionId, isolated: work ? true : frame.worktreePath ? path.resolve(frame.worktreePath) !== path.resolve(project.root) : frame.useIsolatedWorktree, resumePath: frame.worktreePath, branchName: frame.branchName,
          ...(workInput ? { baseCommit: repair?.ours.commitOid ?? workInput.commitOid } : {}), signal: controller.signal }));
        controller.signal.throwIfAborted();
        if (work) authorizeGit(); else authorize();
        if (frame.principal.runtimeWorktreeOnly && path.resolve(worktree.worktreePath) === path.resolve(project.root)) throw new AppError('worktree_required', 'This scope requires an isolated worktree', 403);
        const memory = await timed('memory', async () => {
          let notes = await ensureSharedMemory(worktree.worktreePath, { initialIndex: frame.memoryIndex });
          if (frame.replaceMemoryIndex) {
            if (frame.memoryIndex === undefined) throw new AppError('memory_draft_missing', 'An explicit memory draft requires its content');
            await writeSharedMemory(worktree.worktreePath, 'MEMORY.md', frame.memoryIndex);
            notes = await ensureSharedMemory(worktree.worktreePath);
          }
          for (const alert of frame.recentAlerts ?? []) await recordRecentAlert(worktree.worktreePath, alert);
          return notes;
        });
        return { workBase, workInput, repair, worktree, memory, inputChanges };
      });
      if (prepared.conflict) return { ...base, outcome: 'failed', finalText: '', error: 'Immutable module outputs require a bounded integration repair', workConflict: prepared.conflict };
      const { workBase, workInput, repair, worktree, memory } = prepared;
      const initialMemoryIndex = memory.rawIndex;
      // Registered session worktrees live under Runner state. Only that exact
      // directory becomes readable; retain the normal path/name/link checks.
      const localPolicy = new Policy({ ...this.config, stateDir: path.join(worktree.worktreePath, '.homeagent'),
        protectedPaths: (this.config.protectedPaths ?? []).filter(item => !inside(item, worktree.worktreePath)) });
      const localProject = { ...project, root: worktree.worktreePath, filesystemScope: 'project' as const };
      const memoryPolicy = new Policy({ ...localPolicy.config, stateDir: path.join(worktree.worktreePath, '.homeagent', '.ha-memory-sync.json') });
      const memoryProject = { ...localProject, deniedNames: project.deniedNames.filter(name => name.toLowerCase() !== '.homeagent') };
      let consumed = false;
      const wasDeferredRef = { deferred: false };
      const permission = async (toolName: string, args: Record<string, unknown>): Promise<'allow' | 'deny' | 'defer'> => {
        if (controller.signal.aborted) return 'deny';
        authorize();
        const lower = toolName.toLowerCase();
        const read = /^(?:read|glob|grep|ls|read_file|list_files)$/.test(lower);
        if (!read) nonReadRequested = true;
        const file = /write|edit|filechange|apply.?patch|notebook/i.test(toolName);
        const command = /bash|shell|commandexecution|exec|terminal|run_command/i.test(toolName);
        const shellGranted = frame.principal.scopes.includes('execute') && frame.principal.unrestrictedExecution
          && project.commandMode === 'unrestricted' && frame.principal.scopes.includes('git')
          && project.allowGitWrite && project.allowGitNetwork && project.allowGitPush;
        if (!read && (frame.readOnly || file && (!frame.principal.scopes.includes('write') || project.readOnly) || command && (!frame.principal.scopes.includes('execute') || project.readOnly))) return 'deny';
        // Native permission callbacks have provider-specific argument names. Paths remain bound to this worktree.
        const paths: string[] = [];
        const collect = (value: unknown, depth = 0): boolean => {
          if (depth > 12) return false;
          if (Array.isArray(value)) return value.every(item => collect(item, depth + 1));
          if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
            if (['path', 'file_path', 'move_path', 'cwd', 'workdir', 'workingDirectory', 'grantRoot'].includes(key) && typeof child === 'string') paths.push(child);
            else if (key === 'paths' && Array.isArray(child)) {
              if (!child.every(item => typeof item === 'string')) return false;
              paths.push(...child as string[]);
            }
            else if (key === 'pattern' && typeof child === 'string' && (path.isAbsolute(child) || /(^|[\\/])\.\.([\\/]|$)/.test(child))) return false;
            else if (typeof child === 'object' && !collect(child, depth + 1)) return false;
          }
          return true;
        };
        if (!collect(args)) return 'deny';
        if (file && writePaths && !paths.length) return 'deny';
        for (const name of paths) {
          const relative = path.relative(worktree.worktreePath, path.resolve(worktree.worktreePath, name)).replace(/\\/g, '/');
          if (file && !read && !withinPlannedWrites(relative, writePaths)) return 'deny';
          const equal = (left: string, right: string) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
          const memoryNote = SHARED_MEMORY_FILES.some(file => equal(relative, `.homeagent/${file}`));
          // Only the three public notes are readable through the native tool gate.
          // The directory, synchronization metadata and all other private files stay excluded.
          try { await (memoryNote ? memoryPolicy : localPolicy).resolve(memoryNote ? memoryProject : localProject, name, !read); } catch { return 'deny'; }
        }
        if (read) return paths.length ? 'allow' : 'deny';
        if (!file && !command) return 'deny';
        if (await allowWorkspaceAutomation({ frame, toolName, args, paths, policy: localPolicy, project: localProject, authorize: authorizeGit })) return 'allow';
        if (command && !shellGranted) {
          // Structured verification uses Processes, which applies the executable/alias policy.
          // A provider shell callback still needs the existing unrestricted shell grant.
          if (toolName !== 'run_command' || typeof args.executable !== 'string' || !Array.isArray(args.args) || !args.args.every(item => typeof item === 'string') || args.cwd !== localProject.root) return 'deny';
          try {
            if (!Object.hasOwn(localProject.commandAliases, args.executable)) localPolicy.command(localProject, args.executable);
          } catch { return 'deny'; }
        }
        const digest = approvalDigest(toolName, args, worktree.worktreePath);
        if (!consumed && frame.oneShotApprovedDigest && frame.oneShotApprovedDigest.expiresAt > Date.now() && frame.oneShotApprovedDigest.cmdDigest === digest) {
          consumed = true; return 'allow';
        }
        const preview = typeof args.diff === 'string' ? args.diff : typeof args.patch === 'string' ? args.patch
          : Array.isArray(args.changes) ? args.changes.map(change => {
            if (!change || typeof change !== 'object') return '';
            const item = change as Record<string, unknown>;
            return typeof item.diff === 'string' ? `--- ${String(item.path ?? '')}\n${item.diff}` : '';
          }).filter(Boolean).join('\n\n')
          : typeof args.old_string === 'string' && typeof args.new_string === 'string' ? `--- before\n${args.old_string}\n+++ after\n${args.new_string}`
          : typeof args.content === 'string' ? args.content : undefined;
        const response = await this.request(frame, { kind: 'ask_permission', toolName, toolArgs: args, riskReason: truncate(`Local ${frame.harness} requested ${toolName}${typeof args.reason === 'string' ? `: ${args.reason}` : ''}`, 4000),
          ...(preview ? { diffPreview: truncate(preview, 24000) } : {}) }, send);
        if (response.decision === 'defer') {
          deferred = true; wasDeferredRef.deferred = true;
          // The MCP permission hook has no SDK control response event to wake an adapter.
          // Abort its owned process as soon as the durable control plane says to sleep.
          queueMicrotask(() => controller.abort(new Error('Action deferred for human approval')));
        }
        return response.decision ?? 'deny';
      };
      bridge = await createLocalIpc({ eventId: frame.eventId, sessionId: frame.sessionId, scopeKey: frame.scopeKey, signal: controller.signal,
        onAction: async action => {
          if (action.kind === 'ask_permission') return { ok: true, decision: await permission(action.toolName, action.toolArgs) };
          nonReadRequested = true;
          if (planning || review) return { ok: false, decision: 'deny', message: 'Read-only observers cannot delegate, notify or schedule actions' };
          return this.request(frame, action, send);
        } });
      const reportDetectedModel = (value: string) => {
        const model = harnessModel(value);
        if (!model || model === currentModel) return;
        currentModel = model;
        if (reportModel) {
          authorize();
          send({ type: 'run.progress', eventId: frame.eventId, sessionId: frame.sessionId, summary: '', model });
        }
      };
      const init = (id: string) => {
        authorize(); vendorId = id;
        send({ type: 'run.init_ack', eventId: frame.eventId, sessionId: frame.sessionId, vendorSessionId: id, ...worktree, ...(workBase ? { workBase } : {}) });
      };
      controller.signal.throwIfAborted();
      authorize();
      // Establish the local directory pointer before a CLI can issue bridge calls.
      send({ type: 'run.init_ack', eventId: frame.eventId, sessionId: frame.sessionId, ...(vendorId ? { vendorSessionId: vendorId } : {}), memoryIndex: initialMemoryIndex, ...worktree, ...(workBase ? { workBase } : {}) });
      const verificationSource: VerificationSource | undefined = workInput ? { input: workInput, fingerprint: () => timed('fingerprint', () => fingerprintWorkspaceTree({ project: localProject, policy: localPolicy, authorize: authorizeGit, signal: controller.signal, input: workInput, writePaths })) } : undefined;
      if (recovery && planning && verificationSource && workBase) {
        const originalNotes = await localNotesFingerprint(worktree.worktreePath);
        verifyPlanner = async () => (await verificationSource.fingerprint()).treeOid === workBase.treeOid
          && await localNotesFingerprint(worktree.worktreePath) === originalNotes;
      }
      const frozen = await frozenWorkProposal(this.config, frame, worktree.worktreePath, verificationSource);
      const prompt = frozen ? '' : await buildTurnPrompt({ frame, memory, inputChanges: prepared.inputChanges, policy: localPolicy, project: localProject, signal: controller.signal });
      controller.signal.throwIfAborted(); authorize();
      const result = frozen ? { vendorSessionId: vendorId ?? '', finalText: JSON.stringify({ homeagentWork: frozen }), deferred: false, model: undefined } : await runAdapter({
        harnessInfo: info, worktreePath: worktree.worktreePath,
        ...localBridgeLaunch(),
        ipcPath: bridge.ipcPath, ipcToken: bridge.token, eventId: frame.eventId, sessionId: frame.sessionId, scopeKey: frame.scopeKey,
        vendorSessionId: vendorId, prompt,
        maxTurns: frame.maxTurns, timeoutMs: frame.timeoutMs, readOnly: frame.readOnly,
        ...(claudeSafeUserAtStartup && frame.work && frame.harness === 'claude' ? { claudeSafeUserSettings: true } : {}),
        ...(nativeFullAccess ? { nativeFullAccess: true } : {}),
        ...(frame.model ? { model: frame.model } : {}), ...(frame.thinking ? { thinking: frame.thinking } : {}),
        deniedNames: project.deniedNames, signal: controller.signal, wasDeferredRef,
        onInitSession: init, onProgress: summary => { authorize(); send({ type: 'run.progress', eventId: frame.eventId, sessionId: frame.sessionId, summary: truncate(summary, 2048) }); },
        onModel: reportDetectedModel,
        onApprovalGate: permission,
      });
      vendorId = result.vendorSessionId || vendorId; deferred ||= result.deferred || wasDeferredRef.deferred;
      if (result.model) reportDetectedModel(result.model);
      // A CLI may settle just as cancellation or revocation arrives. Recheck
      // before applying its proposal; a deliberate approval defer may abort.
      if (!deferred) { controller.signal.throwIfAborted(); authorize(); }
      if (!deferred && frame.maintenance && result.finalText.trim().startsWith('{')) {
        // Maintenance proposes a bounded index; the model itself receives no write tools.
        let proposal: unknown;
        try { proposal = JSON.parse(result.finalText); } catch {
          // Pi can append tool excerpts after the proposal.
          proposal = leadingJsonObject(result.finalText);
        }
        if (proposal && typeof proposal === 'object' && typeof (proposal as { homeagentMemory?: unknown }).homeagentMemory === 'string') {
          await writeSharedMemory(worktree.worktreePath, 'MEMORY.md', (proposal as { homeagentMemory: string }).homeagentMemory);
        }
      }
      // A fresh supervisor after the CLI; each fingerprint still opens its
      // own GitContext and revalidates the full source closure and live files.
      const { memoryIndex, diffStat, verified, workOutput } = await withLocalGitSession(async () => {
        const memoryIndex = await timed('memory', () => readSharedMemory(worktree.worktreePath, 'MEMORY.md'));
        let diffStat: string | undefined;
        try {
          const diff = await runLocalGit(worktree.worktreePath, ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'],
            { timeoutMs: 5000, maxBytes: 32768, signal: controller.signal });
          if (diff.code === 0) diffStat = truncate(diff.stdout.toString('utf8'), 16384);
        } catch { /* Diff statistics are optional. */ }
        if (!deferred) { controller.signal.throwIfAborted(); authorize(); }
        finalText = result.finalText;
        const verified = frame.work && !deferred ? await timed('verify', () => collectWorkResult({ frame, proposal: parseWorkProposal(finalText), config: this.config,
          policy: localPolicy, project: localProject, signal: controller.signal, authorize: authorizeGit, permission, source: verificationSource! })) : undefined;
        let workOutput: WorkspaceGitTaskOutput | undefined;
        if (verified && workInput && frame.work && verified.result.status === 'completed') {
          if ((review || planning) && (verified.treeOid !== workInput.treeOid || review && verified.treeOid !== frame.work.inputs[0]?.treeOid)) {
            throw new AppError('observer_mutation', 'A read-only stage changed the assigned input tree; no output was published', 409);
          }
          controller.signal.throwIfAborted(); authorizeGit();
          const git = { project: localProject, policy: localPolicy, authorize: authorizeGit, signal: controller.signal, taskId: frame.work.taskId, executionId: frame.work.executionId, writePaths, verifiedTreeOid: verified.treeOid };
          const directFile = frame.work.directDelivery ? verified.result.artifacts[0] : undefined;
          if (frame.work.directDelivery && (!directFile || !directFile.bytes || verified.result.artifacts.length !== 1 || directFile.path !== writePaths?.[0])) {
            throw new AppError('direct_delivery_binding', 'Direct delivery requires exactly the selected nonempty artifact', 409);
          }
          workOutput = await timed('capture', () => repair ? resolveWorkspaceConflict({ ...git, base: workBase!, conflict: repair }) : captureWorkspaceOutput({ ...git, input: workInput, directFile }));
          if (workOutput.treeOid !== verified.treeOid) throw new AppError('verification_stale', 'Source changed after its final verification snapshot; the output cannot inherit those checks', 409);
        }
        return { memoryIndex, diffStat, verified, workOutput };
      });
      if (!deferred) { controller.signal.throwIfAborted(); authorize(); }
      return { ...base, vendorSessionId: vendorId, outcome: deferred ? 'deferred' : 'completed', finalText: truncate(finalText, 65536), diffStat, memoryIndex,
        ...(verified ? { workResult: verified.result } : {}), ...(workOutput ? { workOutput } : {}) };
    } catch (error) {
      // A failed read-only planner can only start over after an independent
      // tree check. An adapter error alone says nothing about side effects.
      if (verifyPlanner && !deferred && !nonReadRequested && !controller.signal.aborted
        && (adapterFailure === 'network' || adapterFailure === 'quota') && !workFailureFromError(error)) {
        const unchanged = await verifyPlanner().catch(() => false);
        if (unchanged && !nonReadRequested && !controller.signal.aborted) {
          authorize();
          return { ...base, outcome: 'failed', finalText: '', error: workDiagnosis(adapterFailure).title,
            workFailure: adapterFailure, workRetrySafety: 'unchanged_plan' };
        }
      }
      const outcome = deferred ? 'deferred' : controller.signal.aborted ? 'cancelled' : 'failed';
      const failure = frame.work && !deferred ? workFailureFromError(controller.signal.reason) ?? workFailureFromError(error)
        ?? (controller.signal.aborted ? 'interrupted' : adapterFailure) : undefined;
      const message = adapterFailure && failure ? workDiagnosis(failure).title : error instanceof Error ? error.message : 'Local CLI failed';
      return { ...base, vendorSessionId: vendorId, outcome, finalText: truncate(finalText, 65536), error: truncate(message, 2048),
        ...(reports.failures && failure ? { workFailure: failure } : {}) };
    } finally {
      clearTimeout(timeout); signal.removeEventListener('abort', abort);
      for (const [id, reply] of this.replies) if (reply.eventId === frame.eventId) { clearTimeout(reply.timer); this.replies.delete(id); reply.resolve({ ok: false, decision: 'deny', message: 'Run ended' }); }
      await bridge?.close();
    }
  }
}
