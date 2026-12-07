import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../shared/protocol.js';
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
import { ensureSharedMemory, readSharedMemory, writeSharedMemory, recordRecentAlert, SHARED_MEMORY_FILES } from './harnesses/shared-memory.js';
import { localGitArgs, localGitEnvironment } from './harnesses/local-git.js';
import { Policy } from './policy.js';
import { collectWorkResult, frozenWorkProposal, parseWorkProposal, type VerificationSource } from './workspace-report.js';
import { allowWorkspaceAutomation } from './workspace-automation.js';
import { captureWorkspaceOutput, composeWorkspaceOutputs, fingerprintWorkspaceTree, pinWorkspaceBase, resolveWorkspaceConflict, validateWorkspaceSnapshot, type WorkspaceGitBase, type WorkspaceGitConflict, type WorkspaceGitTaskOutput, type WorkspaceGitView } from './harnesses/workspace-git.js';

const exec = promisify(execFile);
type DiscoverHarnesses = () => Promise<InstalledHarnessInfo[]>;
// The default discovery is process-cached; injected functions have isolated entries.
const discovered = new WeakMap<DiscoverHarnesses, Promise<InstalledHarnessInfo[]>>();
// Discovery reuses these metadata objects across Runner connections. Cache the
// in-flight query too, so concurrent hellos never probe the same CLI twice.
const modelLists = new WeakMap<InstalledHarnessInfo, ReturnType<typeof listHarnessModels>>();
export interface HarnessRuntimeOptions {
  harnesses?: InstalledHarnessInfo[];
  discover?: DiscoverHarnesses;
  runTurn?: (options: HarnessTurnOptions) => Promise<{ vendorSessionId: string; finalText: string; deferred: boolean; model?: string }>;
}
interface Reply { resolve: (value: { ok: boolean; decision?: 'allow' | 'deny' | 'defer'; message?: string }) => void; timer: NodeJS.Timeout; eventId: string }
const truncate = (text: string, max: number) => { const bytes = Buffer.from(text); return bytes.length <= max ? text : bytes.subarray(0, max).toString('utf8').replace(/\uFFFD$/, ''); };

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
  async execute(frame: RunExecute, send: (message: RunnerToServerMsg) => void, signal: AbortSignal, reportModel = false, nativeFullAccessAdmitted = false): Promise<RunFinished> {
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
    const base = { type: 'run.finished' as const, eventId: frame.eventId, sessionId: frame.sessionId };
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timeout = setTimeout(() => controller.abort(new Error('CLI time limit exceeded')), frame.timeoutMs).unref();
    let bridge: Awaited<ReturnType<typeof createLocalIpc>> | undefined;
    try {
      controller.signal.throwIfAborted();
      const project = authorize();
      const info = (await this.installed()).find(item => item.kind === frame.harness);
      if (!info) throw new AppError('harness_unavailable', `The Runner does not have ${frame.harness} installed`, 409);
      controller.signal.throwIfAborted();
      const authorizeGit = () => {
        const current = authorize();
        if (!frame.work || frame.work.ownerSessionId !== frame.sessionId || !frame.useIsolatedWorktree || (frame.access ?? 'worktree') !== 'worktree'
          || frame.readOnly || current.readOnly || !frame.principal.scopes.includes('git') || !frame.principal.scopes.includes('write') || !current.allowGitWrite) {
          throw new AppError('workspace_binding', 'Workspace execution requires the current isolated task owner and Git/write grants', 403);
        }
        return current;
      };
      let workBase: WorkspaceGitBase | undefined, workInput: WorkspaceGitView | undefined, repair: WorkspaceGitConflict | undefined;
      const primaryGit = { project, policy: new Policy(this.config), authorize: authorizeGit, signal: controller.signal };
      if (frame.work) {
        authorizeGit();
        workBase = await pinWorkspaceBase({ ...primaryGit, workId: frame.work.workId, revision: frame.work.revision, baseCommit: frame.work.baseCommit });
        if (frame.work.base) {
          await validateWorkspaceSnapshot({ ...primaryGit, snapshot: frame.work.base as WorkspaceGitBase });
          if (frame.work.base.commitOid !== workBase.commitOid || frame.work.base.manifestDigest !== workBase.manifestDigest) throw new AppError('work_base_binding', 'Assigned workspace base differs from its immutable local ref', 409);
        }
        workInput = workBase;
        if (frame.work.inputs.length || frame.work.repair) {
          const composed = await composeWorkspaceOutputs({ ...primaryGit, base: workBase, outputs: frame.work.inputs as WorkspaceGitTaskOutput[] });
          if (composed.status === 'conflict') {
            if (!frame.work.repair) return { ...base, outcome: 'failed', finalText: '', error: 'Immutable module outputs require a bounded integration repair', workConflict: composed.conflict };
            // The helper revalidates the exact source closure again before publishing a repair.
            const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
            if (canonical(composed.conflict) !== canonical(frame.work.repair)) throw new AppError('work_conflict_binding', 'Repair does not match the current immutable input conflict', 409);
            repair = composed.conflict;
          } else {
            if (frame.work.repair) throw new AppError('work_conflict_binding', 'Assigned repair has no matching composition conflict', 409);
            workInput = composed.snapshot;
          }
        }
      }
      const worktree = await prepareWorktree({ projectRoot: project.root, stateDir: this.config.stateDir, sessionId: frame.work?.ownerSessionId ?? frame.sessionId, isolated: frame.work ? true : frame.worktreePath ? path.resolve(frame.worktreePath) !== path.resolve(project.root) : frame.useIsolatedWorktree, resumePath: frame.worktreePath, branchName: frame.branchName,
        ...(workInput ? { baseCommit: repair?.ours.commitOid ?? workInput.commitOid } : {}), signal: controller.signal });
      controller.signal.throwIfAborted();
      if (frame.work) authorizeGit(); else authorize();
      if (frame.principal.runtimeWorktreeOnly && path.resolve(worktree.worktreePath) === path.resolve(project.root)) throw new AppError('worktree_required', 'This scope requires an isolated worktree', 403);
      let memory = await ensureSharedMemory(worktree.worktreePath, { initialIndex: frame.memoryIndex });
      if (frame.replaceMemoryIndex) {
        if (frame.memoryIndex === undefined) throw new AppError('memory_draft_missing', 'An explicit memory draft requires its content');
        await writeSharedMemory(worktree.worktreePath, 'MEMORY.md', frame.memoryIndex);
        memory = await ensureSharedMemory(worktree.worktreePath);
      }
      const initialMemoryIndex = await readSharedMemory(worktree.worktreePath, 'MEMORY.md');
      for (const alert of frame.recentAlerts ?? []) await recordRecentAlert(worktree.worktreePath, alert);
      // Registered session worktrees live under Runner state. Only that exact
      // directory becomes readable; retain the normal path/name/link checks.
      const localPolicy = new Policy({ ...this.config, stateDir: path.join(worktree.worktreePath, '.homeagent'),
        protectedPaths: (this.config.protectedPaths ?? []).filter(item => !inside(item, worktree.worktreePath)) });
      const localProject = { ...project, root: worktree.worktreePath, filesystemScope: 'project' as const };
      const memoryPolicy = new Policy({ ...localPolicy.config, stateDir: path.join(worktree.worktreePath, '.homeagent', '.ha-memory-sync.json') });
      const memoryProject = { ...localProject, deniedNames: project.deniedNames.filter(name => name.toLowerCase() !== '.homeagent') };
      const entries: string[] = [];
      const list = async (relative = '.', depth = 0): Promise<void> => {
        if (entries.length >= 160 || depth > 2) return;
        for await (const item of await opendir(path.join(worktree.worktreePath, relative))) {
          if (entries.length >= 160 || controller.signal.aborted) break;
          const name = path.join(relative, item.name);
          try { await localPolicy.resolve(localProject, name); } catch { continue; }
          entries.push(`${name.replace(/\\/g, '/')}${item.isDirectory() ? '/' : ''}`);
          if (item.isDirectory()) await list(name, depth + 1);
        }
      };
      await list();
      let consumed = false;
      const wasDeferredRef = { deferred: false };
      const permission = async (toolName: string, args: Record<string, unknown>): Promise<'allow' | 'deny' | 'defer'> => {
        if (controller.signal.aborted) return 'deny';
        authorize();
        const lower = toolName.toLowerCase();
        const read = /^(?:read|glob|grep|ls|read_file|list_files)$/.test(lower);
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
        for (const name of paths) {
          const relative = path.relative(worktree.worktreePath, path.resolve(worktree.worktreePath, name)).replace(/\\/g, '/');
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
      const bridgeHint = `Use the HomeAgent bridge to set a follow-up or hand work to another engine. Routine checks should finish silently. Read only permitted paths inside this worktree. A bounded entry index (not a complete tree) follows:\n${truncate(entries.join('\n'), 12000)}`;
      const promptBudget = 131072 - Buffer.byteLength(memory.index) - Buffer.byteLength(bridgeHint) - 16;
      const verificationSource: VerificationSource | undefined = workInput ? { input: workInput, fingerprint: () => fingerprintWorkspaceTree({ project: localProject, policy: localPolicy, authorize: authorizeGit, signal: controller.signal, input: workInput! }) } : undefined;
      const frozen = await frozenWorkProposal(this.config, frame, worktree.worktreePath, verificationSource);
      const result = frozen ? { vendorSessionId: vendorId ?? '', finalText: JSON.stringify({ homeagentWork: frozen }), deferred: false, model: undefined } : await (this.options.runTurn ?? runHarnessTurn)({
        harnessInfo: info, worktreePath: worktree.worktreePath,
        ...localBridgeLaunch(),
        ipcPath: bridge.ipcPath, ipcToken: bridge.token, eventId: frame.eventId, sessionId: frame.sessionId, scopeKey: frame.scopeKey,
        vendorSessionId: vendorId, prompt: `${truncate(frame.prompt, promptBudget)}\n\n${memory.index}\n\n${bridgeHint}`,
        maxTurns: frame.maxTurns, timeoutMs: frame.timeoutMs, readOnly: frame.readOnly,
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
      const memoryIndex = await readSharedMemory(worktree.worktreePath, 'MEMORY.md');
      let diffStat: string | undefined;
      try { diffStat = truncate((await exec('git', localGitArgs(['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD']), { cwd: worktree.worktreePath, env: localGitEnvironment(), windowsHide: true, timeout: 5000, maxBuffer: 32768, signal: controller.signal })).stdout, 16384); } catch { /* Non-Git projects have no diff stat. */ }
      if (!deferred) { controller.signal.throwIfAborted(); authorize(); }
      finalText = result.finalText;
      const verified = frame.work && !deferred ? await collectWorkResult({ frame, proposal: parseWorkProposal(finalText), config: this.config,
        policy: localPolicy, project: localProject, signal: controller.signal, authorize: authorizeGit, permission, source: verificationSource! }) : undefined;
      let workOutput: WorkspaceGitTaskOutput | undefined;
      if (verified && workInput && frame.work && verified.result.status === 'completed') {
        controller.signal.throwIfAborted(); authorizeGit();
        const git = { project: localProject, policy: localPolicy, authorize: authorizeGit, signal: controller.signal, taskId: frame.work.taskId, executionId: frame.work.executionId };
        workOutput = repair ? await resolveWorkspaceConflict({ ...git, base: workBase!, conflict: repair }) : await captureWorkspaceOutput({ ...git, input: workInput });
        if (workOutput.treeOid !== verified.treeOid) throw new AppError('verification_stale', 'Source changed after its final verification snapshot; the output cannot inherit those checks', 409);
      }
      if (!deferred) { controller.signal.throwIfAborted(); authorize(); }
      return { ...base, vendorSessionId: vendorId, outcome: deferred ? 'deferred' : 'completed', finalText: truncate(finalText, 65536), diffStat, memoryIndex,
        ...(verified ? { workResult: verified.result } : {}), ...(workOutput ? { workOutput } : {}) };
    } catch (error) {
      return { ...base, vendorSessionId: vendorId, outcome: deferred ? 'deferred' : signal.aborted || controller.signal.aborted ? 'cancelled' : 'failed', finalText: truncate(finalText, 65536), error: truncate(error instanceof Error ? error.message : 'Local CLI failed', 2048) };
    } finally {
      clearTimeout(timeout); signal.removeEventListener('abort', abort);
      for (const [id, reply] of this.replies) if (reply.eventId === frame.eventId) { clearTimeout(reply.timer); this.replies.delete(id); reply.resolve({ ok: false, decision: 'deny', message: 'Run ended' }); }
      await bridge?.close();
    }
  }
}
