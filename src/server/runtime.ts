import { randomUUID } from 'node:crypto';
import { AppError, projectGranted, type Principal, type ToolResult } from '../shared/protocol.js';
import { toolDefinitions, toolSchemas, toolScope, type ToolName } from '../shared/tools.js';
import { loadRuntimeConfig } from '../runtime/config.js';
import { RuntimeStore } from '../runtime/store.js';
import { MemoryStore } from '../runtime/memory-store.js';
import { createLlmDriver, formatCliRequest, parseCliResponse } from '../runtime/llm-driver.js';
import { ScopeWorker } from '../runtime/scope-worker.js';
import { stableJson } from '../runtime/defer-hook.js';
import { TimerService } from '../runtime/timers.js';
import { OutboxDispatcher } from '../runtime/outbox.js';
import type { LlmDriver, ProbeCommand, RuntimeConfig, RuntimeEvent, RuntimeSession, ScopeBinding, ToolCall } from '../runtime/types.js';
import { hash, type Device, type Store } from './store.js';
import type { Hub } from './hub.js';
import type { WebPushService } from './push.js';
import { InboxWorker, type LocalReceipt } from './runtime/inbox-worker.js';
import { mayOfferFailover } from '../runtime/workspace-failover.js';
import { ApprovalGate } from './runtime/approval-gate.js';
import { harnessKindSchema, runExecuteSchema, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, type AccessMode, type HarnessKind, type HarnessModel, type RunBridgeRequest, type RunBridgeResponse, type RunExecute } from '../shared/protocol-v2.js';
import { plannedWrites, workspaceDependencies } from '../runtime/workspace-graph.js';
import { nextCronRun, setFollowup } from '../runtime/timers.js';
import { WorkspaceService } from './workspaces.js';
import { workspaceExecutionPrompt } from './workspace-execution.js';

function value(output: ToolResult): unknown {
  if (output.isError) {
    const detail = output.structuredContent;
    throw new AppError(String(detail?.error ?? 'runner_rejected'), String(detail?.message ?? 'Runner rejected the operation'), 409);
  }
  if (output.structuredContent) return output.structuredContent;
  const text = output.content.map(item => item.text).join('\n');
  try { return JSON.parse(text); } catch { return text; }
}

/** Owns background lifecycles; SQLite and the authenticated Runner remain shared with the manual control plane. */
export class ServerRuntime {
  readonly store: RuntimeStore;
  readonly workspaces: WorkspaceService;
  readonly memory: MemoryStore;
  readonly worker: ScopeWorker | InboxWorker;
  readonly approvals: ApprovalGate;
  readonly localCli: boolean;
  readonly timers: TimerService;
  readonly outbox: OutboxDispatcher;
  readonly config: RuntimeConfig;
  readonly configured: boolean;
  private housekeeping?: NodeJS.Timeout;
  private closed = false;
  private started = false;
  private runSignals = new Map<string, AbortSignal>();
  private memoryUpdates = new Map<string, Promise<void>>();
  private wake = (event: RuntimeEvent) => {
    if (this.started && !this.closed && this.canRun(event.scopeKey)) void this.worker.wake(event.scopeKey).catch(() => {});
  };

  constructor(private legacy: Store, private hub: Hub, config?: RuntimeConfig, driver?: LlmDriver, push?: WebPushService, options: { approvalHotWaitMs?: number } = {}) {
    this.config = config ?? loadRuntimeConfig({}, './data/server.sqlite');
    this.store = new RuntimeStore(legacy.db);
    this.workspaces = new WorkspaceService(this, legacy);
    this.memory = new MemoryStore(this.config.memoryDir, this.config.limits);
    this.localCli = !driver && this.config.executionMode !== 'legacy';
    this.approvals = new ApprovalGate(this.store, { ttlMs: this.config.limits.deferredApprovalTtlMs, hotWaitMs: options.approvalHotWaitMs });
    this.configured = this.localCli || Boolean(driver || this.config.provider === 'cli' || this.config.provider === 'openai' || this.config.provider !== 'disabled' && this.config.apiKey);
    const model = driver ?? createLlmDriver(this.config, { cli: async request => {
      if (!request.scopeKey) throw new AppError('scope_required', 'CLI inference requires a bound scope');
      const scope = this.requireScope(request.scopeKey);
      const receipt = await hub.generateLocal(scope, formatCliRequest(request), request.signal, this.config.cliExecutable);
      return parseCliResponse(receipt);
    } });
    this.worker = this.localCli ? new InboxWorker({
      store: this.store, canDrain: key => this.canRun(key), maxRunsPerHour: Math.min(12, Math.max(1, this.config.limits.maxRunsPerHour ?? 12)),
      timeoutMs: this.config.limits.runTimeoutMs, execute: (scope, event, session, signal) => this.executeLocal(scope, event, session, signal),
      order: (key, active) => this.workspaces.store.queue.order(key, active),
      maxConcurrentRuns: this.config.limits.maxConcurrentRuns,
      maxConcurrentRunsPerDevice: this.config.limits.maxConcurrentRunsPerDevice,
      admit: (event, active, freeSlots) => this.workspaces.store.admit(event, active, {
        freeSlots,
        parallel: this.legacy.get<Device>('devices', this.store.getScope(event.scopeKey)!.deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_PARALLEL_CAPABILITY) === true,
        maxRunsPerHour: Math.min(12, Math.max(1, this.config.limits.maxRunsPerHour ?? 12)), timeoutMs: this.config.limits.runTimeoutMs,
      }),
      onFinished: (event, receipt) => {
        this.workspaces.store.finish(event.id, receipt.workResult, receipt.outcome,
          { message: receipt.error, code: receipt.workFailure }, receipt.workOutput, receipt.workConflict, receipt.workMetrics, receipt.failoverOffer);
        if (receipt.failoverOffer && this.workspaces.store.run(event.id)?.failover) return 'failover';
      },
      onFailed: (event, message, code) => { this.workspaces.store.finish(event.id, undefined, 'failed', { message, code }); },
    }) : new ScopeWorker({
      store: this.store, memory: this.memory, driver: { generate: request => {
        if (request.scopeKey) this.requireScope(request.scopeKey);
        return model.generate(request);
      } }, limits: this.config.provider === 'cli' ? { ...this.config.limits, compactAtTokens: Math.min(32000, this.config.limits.compactAtTokens) } : this.config.limits,
      tools: toolDefinitions.filter(tool => Object.hasOwn(toolSchemas, tool.name) && tool.name !== 'save_project_note').map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      executeTool: (scope, call, signal) => this.execute(scope, call, signal),
      previewTool: (scope, call, signal) => this.preview(scope, call, signal),
      beforeRun: (scope, event, session, signal) => this.prepareDreaming(scope, event, session, signal),
      allowUnattendedTool: (scope, call, signal) => this.allowTest(scope, call, signal),
      canDrain: key => this.canRun(key),
    });
    if (this.localCli) hub.onHarnessBridge = (deviceId, request) => this.bridge(deviceId, request);
    this.timers = new TimerService(this.store, { probe: (scope, command) => this.probe(scope, command), onError: () => {} });
    this.outbox = new OutboxDispatcher(this.store, {
      wecomWebhook: this.config.wecomWebhook, telegramToken: this.config.telegramToken, telegramChatId: this.config.telegramChatId,
      webpushDeliver: push ? item => push.deliver(item) : undefined,
      onAcknowledged: item => {
        if (item.channel !== 'dashboard') return;
        const channels: Array<'webpush' | 'wecom' | 'telegram'> = [];
        if (push?.hasSubscriptions()) channels.push('webpush');
        if (this.config.wecomWebhook) channels.push('wecom');
        if (this.config.telegramToken && this.config.telegramChatId) channels.push('telegram');
        for (const channel of channels) this.store.enqueueOutbox({
          scopeKey: item.scopeKey, sessionId: item.sessionId, channel, kind: item.kind,
          dedupeKey: item.dedupeKey ?? `dashboard:${item.id}`, payload: item.payload,
        });
      },
      onSent: async item => {
        const lines = this.store.recentAlerts(item.scopeKey).slice(0, 200).map(alert => `${new Date(alert.sentAt ?? alert.createdAt).toISOString()} | ${alert.channel} | ${alert.dedupeKey ?? alert.id}`);
        await this.memory.write(item.scopeKey, 'recent-alerts.md', `# Sent notifications (last 48 hours)\n\n${lines.join('\n')}\n`);
      },
    });
    this.store.on('event', this.wake);
  }

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.store.recoverInterrupted();
    this.workspaces.store.recover();
    this.outbox.start();
    if (this.config.enabled && this.configured) {
      for (const scope of this.store.listScopes()) this.ensureDreaming(scope);
      this.timers.start();
      this.housekeeping = setInterval(() => {
        this.store.expireDeferred();
        for (const key of this.store.pendingScopes()) this.wake({ scopeKey: key } as RuntimeEvent);
      }, 1000).unref();
      for (const key of this.store.pendingScopes()) this.wake({ scopeKey: key } as RuntimeEvent);
    }
  }

  state() {
    const scopes = this.store.listScopes(), models = new Map<string, HarnessModel>();
    for (const deviceId of new Set(scopes.map(scope => scope.deviceId))) {
      for (const model of this.legacy.get<{ models?: HarnessModel[] }>('runnerHarnesses', deviceId)?.models ?? []) {
        models.set(`${model.harness}:${model.id}`, model);
      }
    }
    const scopeEngines = scopes.map(scope => {
      const info = this.hub.localHarnessInfo(scope.deviceId);
      const current = this.hub.localHarnessInfo(scope.deviceId, true);
      const capabilities = this.legacy.get<Device>('devices', scope.deviceId)?.capabilities;
      const planningAvailable = this.canPlan(scope);
      const reason = !this.localCli || !this.config.enabled ? 'Local CLI runtime is not enabled' : this.hub.nativeFullUnavailable(scope);
      const nativeFull = reason ? [] : (info?.harnesses ?? []).filter(harness => !this.hub.nativeFullUnavailable(scope, harness));
      return {
        scopeKey: scope.scopeKey, defaultHarness: this.config.defaultHarness ?? 'codex',
        ...(info ? { harnesses: info.harnesses } : {}),
        reviewHarnesses: capabilities?.includes(LOCAL_WORKSPACE_REVIEW_CAPABILITY) ? current?.harnesses ?? [] : [],
        failoverAvailable: new Set(current?.harnesses).size >= 2 && this.hub.supportsWorkspaceFailover(scope.deviceId),
        planningAvailable, directDeliveryAvailable: planningAvailable && this.hub.directDeliveryAvailable(scope.deviceId),
        models: (info?.models ?? []).filter(model => info!.harnesses.includes(model.harness)).sort((a, b) => a.harness.localeCompare(b.harness) || a.id.localeCompare(b.id)),
        nativeFull, ...(!nativeFull.length ? { nativeFullReason: reason ?? 'No available local engine' } : {}),
      };
    });
    const scopeAccess = scopes.map(scope => {
      const access: AccessMode[] = ['readonly'];
      if (scope.allowWrites || scope.allowExecution) {
        access.push('worktree');
        if (!scope.worktreeOnly) access.push('full');
      }
      if (scopeEngines.find(info => info.scopeKey === scope.scopeKey)?.nativeFull.length) access.push('native_full');
      return { scopeKey: scope.scopeKey, access };
    });
    return {
      enabled: this.config.enabled, configured: this.configured, provider: this.config.provider, model: this.config.model,
      executionMode: this.localCli ? 'local_cli' : 'legacy',
      scopes, models: [...models.values()].sort((a, b) => a.harness.localeCompare(b.harness) || a.id.localeCompare(b.id)), scopeAccess, scopeEngines,
      events: this.store.listEvents(undefined, 100),
      sessions: this.store.listSessions(undefined, 100).map(({ messages, ...session }) => ({ ...session, messageCount: messages.length })),
      approvals: this.store.listDeferred().filter(call => call.state === 'pending' || call.state === 'resolved'),
      timers: this.store.listTimers(), outbox: this.store.listOutbox(undefined, 100),
      activeScopes: this.worker.activeScopeKeys(), limits: this.config.limits, serverTime: Date.now(),
    };
  }

  requireScope(key: string, enabled = true): ScopeBinding {
    const scope = this.store.getScope(key);
    if (!scope) throw new AppError('scope_not_found', 'Scope is not registered', 404);
    if (enabled && !scope.enabled) throw new AppError('scope_disabled', 'Scope is disabled', 409);
    const device = this.legacy.get<Device>('devices', scope.deviceId);
    if (!device || device.revoked || device.paused || device.assistSessionId) throw new AppError('device_unavailable', 'Bound device is unavailable', 409);
    const permissions = device.permissions;
    const projects = permissions ? permissions.expiresAt && permissions.expiresAt <= Date.now() ? permissions.fallbackProjects : permissions.projects : [];
    const project = projects.find(project => project.id === scope.projectId);
    if (!project) throw new AppError('scope_unavailable', 'Bound project is no longer authorized', 409);
    if (!scope.rootHash || scope.rootHash !== hash(project.root) || scope.permissionRevision !== permissions!.revision) {
      throw new AppError('scope_reconfirmation', 'Device directory or permissions changed; save the scope binding again before running', 409);
    }
    return scope;
  }

  requestWake(scopeKey: string) { this.wake({ scopeKey } as RuntimeEvent); }

  /** Administrator-only queue diagnostics. A busy queue is not a failed run. */
  queueCapacity(key: string) {
    const now = Date.now(), scope = this.store.getScope(key)!;
    const hourlyLimit = Math.min(12, Math.max(1, this.config.limits.maxRunsPerHour ?? 12));
    const hourlyUsed = this.store.runsStarted(key, now);
    const slots = this.worker instanceof InboxWorker ? this.worker.capacity(scope.deviceId) : undefined;
    const reason = !this.canRun(key) ? 'unavailable' : hourlyUsed >= hourlyLimit ? 'hourly' : slots?.reason;
    return { ...slots, reason, hourlyUsed, hourlyLimit, resetsAt: (Math.floor(now / 3600000) + 1) * 3600000 };
  }

  private canRun(key: string) {
    if (!this.config.enabled || !this.configured) return false;
    try {
      const scope = this.requireScope(key), device = this.legacy.get<Device>('devices', scope.deviceId)!;
      // Permissions may arrive before runner.hello; keep durable handoffs queued until engine discovery is available.
      return (!this.localCli || !!this.hub.localHarnessInfo(scope.deviceId, true))
        && this.hub.devices().some(candidate => candidate.id === scope.deviceId && candidate.online) && !device.permissionError && device.permissionAppliedRevision === device.permissions?.revision;
    } catch { return false; }
  }

  principal(scope: ScopeBinding): Principal {
    return {
      id: `runtime:${scope.scopeKey}`, displayName: 'HomeAgent Runtime', bindingMode: 'bound_projects',
      authorizationId: `runtime:${scope.scopeKey}`, authorizationRevision: scope.updatedAt,
      devices: [scope.deviceId], projects: [scope.projectId], projectGrants: { [scope.deviceId]: [scope.projectId] },
      scopes: ['read', ...(scope.allowWrites ? ['write' as const] : []), ...(scope.allowExecution ? ['execute' as const] : []), ...(scope.allowGit ? ['git' as const] : [])],
      machineAccess: false, unrestrictedExecution: scope.allowExecution, runtimeWorktreeOnly: scope.worktreeOnly,
    };
  }

  private checkRunAccess(scope: ScopeBinding, access: unknown, isolatedWorktree: unknown) {
    const full = access === 'full';
    if (scope.worktreeOnly && (full || this.localCli && isolatedWorktree === false)) throw new AppError('worktree_required', 'This scope requires an isolated worktree', 403);
    if (full && !scope.allowWrites && !scope.allowExecution) throw new AppError('scope_forbidden', '当前范围未授权写入或执行，无法使用完全访问。', 403);
  }

  private requireNativeFull(scopeKey: string, harness: unknown) {
    try {
      const scope = this.requireScope(scopeKey);
      const engine = harnessKindSchema.safeParse(harness);
      const reason = !this.localCli || !this.config.enabled ? 'Local CLI runtime is not enabled'
        : !engine.success ? 'Select an explicit local engine' : this.hub.nativeFullUnavailable(scope, engine.data);
      if (reason) throw new Error(reason);
      return scope;
    } catch (error) {
      throw new AppError('native_full_unavailable', error instanceof Error ? error.message : 'Native access is unavailable', 409);
    }
  }

  submitFromBrowser(scopeKey: string, text: string, options: { dedupeKey?: string; sessionId?: string; payload?: Record<string, unknown> } = {}) {
    return this.submitEvent(scopeKey, text, options, true);
  }

  submit(scopeKey: string, text: string, options: { source?: string; dedupeKey?: string; sessionId?: string; payload?: Record<string, unknown> } = {}) {
    return this.submitEvent(scopeKey, text, options);
  }

  private submitEvent(scopeKey: string, text: string, options: { source?: string; dedupeKey?: string; sessionId?: string; payload?: Record<string, unknown> }, browser = false) {
    const native = options.payload?.access === 'native_full';
    if (native && !browser) throw new AppError('native_full_operator_only', 'Native access requires an authenticated browser operator send', 403);
    const binding = native ? this.requireNativeFull(scopeKey, options.payload?.harness) : this.requireScope(scopeKey);
    const payload: Record<string, unknown> = { ...options.payload, text, ...(native ? { nativeBindingRevision: binding.updatedAt } : {}) };
    // Signed webhook data also enters here, without the browser route's normalization.
    if (payload.access === 'full') payload.isolatedWorktree = false;
    this.checkRunAccess(binding, payload.access, payload.isolatedWorktree);
    if (options.sessionId) {
      const session = this.store.getSession(options.sessionId);
      if (!session || session.scopeKey !== scopeKey) throw new AppError('session_scope_mismatch', 'Session does not belong to this scope', 409);
      if (session.status === 'waiting_approval') throw new AppError('approval_pending', 'Resolve the pending approval before replying to this session', 409);
    }
    const source = native ? 'user_native' : options.source ?? 'user';
    try { return this.store.enqueueEvent({ scopeKey, source, dedupeKey: options.dedupeKey ?? randomUUID(), sessionId: options.sessionId ?? null, payload }); }
    catch (error) {
      if (error instanceof Error && /dedupe key reuse/.test(error.message)) throw new AppError('dedupe_conflict', 'Delivery ID was already used for a different event', 409);
      throw error;
    }
  }

  submitFromPrincipal(principal: Principal, scopeKey: string, text: string, dedupeKey?: string, sessionId?: string) {
    const scope = this.requireScope(scopeKey);
    if (principal.assist || principal.workIds !== undefined || !projectGranted(principal, scope.deviceId, scope.projectId) || !principal.scopes.includes('write') || principal.tools && !principal.tools.includes('submit_event')) {
      throw new AppError('scope_forbidden', 'This client cannot submit events to that scope', 403);
    }
    return this.submit(scopeKey, text, { source: `mcp:${principal.id}`, dedupeKey, sessionId });
  }

  private authorize(principal: Principal, scope: ScopeBinding, tool: string, write: boolean) {
    if (principal.assist || principal.workIds !== undefined || !projectGranted(principal, scope.deviceId, scope.projectId) || !principal.scopes.includes(write ? 'write' : 'read') || principal.tools && !principal.tools.includes(tool) || (principal.authorizationExpiresAt ?? Infinity) <= Date.now() || (principal.credentialExpiresAt ?? Infinity) <= Date.now()) throw new AppError('scope_forbidden', 'Client is not authorized for this project operation', 403);
  }
  private findRun(id: string) {
    const event = this.store.getEvent(id), session = this.store.getSession(id) ?? (event?.sessionId ? this.store.getSession(event.sessionId) : undefined);
    const key = session?.scopeKey ?? event?.scopeKey;
    if (!key) throw new AppError('run_not_found', 'Run not found', 404);
    return { event, session, scope: this.requireScope(key, false) };
  }
  delegateRun(principal: Principal, args: { scope_key: string; prompt: string; harness?: HarnessKind; isolated_worktree?: boolean; dedupe_key?: string }) {
    const scope = this.requireScope(args.scope_key); this.authorize(principal, scope, 'delegate_run', true);
    const receipt = this.submit(scope.scopeKey, args.prompt, { source: `mcp:${principal.id}`, dedupeKey: args.dedupe_key, payload: { ...(args.harness ? { harness: args.harness } : {}), isolatedWorktree: args.isolated_worktree ?? true } });
    return { runId: receipt.event.id, eventId: receipt.event.id, sessionId: receipt.event.sessionId, status: 'queued' as const, inserted: receipt.inserted };
  }
  steerOrReply(principal: Principal, args: { run_id: string; message: string; harness?: HarnessKind; dedupe_key?: string }) {
    const run = this.findRun(args.run_id); this.authorize(principal, run.scope, 'steer_or_reply', true);
    if (!run.session && run.event?.status === 'pending') {
      run.session = this.store.createSession(run.scope.scopeKey);
      this.store.bindEventSession(run.event.id, run.session.id);
    }
    if (!run.session) throw new AppError('run_not_started', 'Wait until the queued run has created its session', 409);
    const receipt = this.submit(run.scope.scopeKey, args.message, { source: `mcp_reply:${principal.id}`, sessionId: run.session.id, dedupeKey: args.dedupe_key, payload: args.harness ? { harness: args.harness } : {} });
    return { runId: receipt.event.id, eventId: receipt.event.id, sessionId: run.session.id, status: 'queued' as const, inserted: receipt.inserted };
  }
  resolveApproval(principal: Principal, args: { approval_id: string; decision: 'approve' | 'reject'; note?: string }) {
    const call = this.store.getDeferred(args.approval_id);
    if (!call) throw new AppError('approval_not_found', 'Approval not found', 404);
    const scope = this.requireScope(call.scopeKey); this.authorize(principal, scope, 'resolve_approval', true);
    return this.resolveApprovalFromAdmin(call.id, args.decision === 'approve' ? 'approved' : 'rejected', args.note);
  }
  resolveApprovalFromAdmin(id: string, decision: 'approved' | 'rejected', note?: string) {
    const call = this.store.getDeferred(id);
    if (!call) throw new AppError('approval_not_found', 'Approval not found', 404);
    this.requireScope(call.scopeKey);
    const originWork = typeof call.preview.eventId === 'string' ? this.workspaces.store.run(call.preview.eventId) : undefined;
    if (originWork && this.workspaces.store.require(originWork.workId).revision !== originWork.revision) throw new AppError('approval_obsolete', 'This action belongs to obsolete work requirements; request a new preview in the current revision', 409);
    if (call.expiresAt <= Date.now()) throw new AppError('approval_expired', 'Approval has expired', 410);
    if (call.state !== 'pending' || call.decision) throw new AppError('approval_consumed', 'Approval already resolved', 409);
    return call.preview.localHarness ? this.approvals.resolve(id, decision, note) : this.store.resolveDeferred(id, decision, Date.now(), note);
  }
  inspectRuns(principal: Principal, args: { scope_key?: string; run_id?: string; limit?: number }) {
    const limit = Math.min(100, Math.max(1, args.limit ?? 20));
    if (args.run_id) {
      const run = this.findRun(args.run_id); this.authorize(principal, run.scope, 'inspect_runs', false);
      return { events: run.event ? [run.event] : this.store.listEvents(run.scope.scopeKey, limit).filter(event => event.sessionId === run.session?.id), sessions: run.session ? [this.sessionView(run.session)] : [], approvals: this.store.listDeferred(run.scope.scopeKey).filter(call => call.sessionId === run.session?.id && call.state === 'pending') };
    }
    const allowed = this.store.listScopes().filter(scope => {
      if (args.scope_key && args.scope_key !== scope.scopeKey) return false;
      try { this.authorize(principal, scope, 'inspect_runs', false); return true; } catch { return false; }
    });
    if (args.scope_key && !allowed.length) throw new AppError('scope_forbidden', 'Scope is not authorized', 403);
    const keys = new Set(allowed.map(scope => scope.scopeKey));
    return { events: this.store.listEvents(undefined, 10000).filter(event => keys.has(event.scopeKey)).slice(0, limit), sessions: this.store.listSessions(undefined, 10000).filter(session => keys.has(session.scopeKey)).slice(0, limit).map(session => this.sessionView(session)), approvals: this.store.listDeferred().filter(call => keys.has(call.scopeKey) && call.state === 'pending').slice(0, limit) };
  }
  private sessionView({ messages, ...session }: RuntimeSession) { return session; }
  private canPlan(scope: ScopeBinding) {
    return this.localCli && this.config.enabled && scope.enabled && scope.allowGit && scope.allowWrites
      && !!this.legacy.get<Device>('devices', scope.deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_PLANNING_CAPABILITY)
      && !!this.hub.localHarnessInfo(scope.deviceId, true)?.harnesses.length;
  }
  listRunners(principal: Principal) {
    if (principal.assist || principal.workIds !== undefined || !principal.scopes.includes('read') || principal.tools && !principal.tools.includes('list_runners')) throw new AppError('scope_forbidden', 'Runner discovery is not authorized', 403);
    return this.hub.devices(principal).filter(device => !device.assistSessionId).map(device => {
      const info = this.legacy.get<{ harnesses: Array<{kind: HarnessKind; version: string}> }>('runnerHarnesses', device.id);
      return { id: device.id, name: device.name, platform: device.platform, online: device.online, harnesses: info?.harnesses.map(({kind,version}) => ({kind,version})) ?? [], projects: device.projects.map(project => ({ id: project.id })), scopes: this.store.listScopes().filter(scope => scope.deviceId === device.id && projectGranted(principal, device.id, scope.projectId)).map(scope => {
        const planningAvailable = this.canPlan(scope);
        return { scope_key: scope.scopeKey, project: scope.projectId, enabled: scope.enabled, planningAvailable,
          directDeliveryAvailable: planningAvailable && this.hub.directDeliveryAvailable(scope.deviceId) };
      }) };
    });
  }
  private async executeLocal(scope: ScopeBinding, event: RuntimeEvent, session: RuntimeSession, signal: AbortSignal): Promise<LocalReceipt> {
    const native = event.payload.access === 'native_full';
    if (native && event.source !== 'user_native') throw new AppError('native_full_operator_only', 'Native access requires an authenticated browser operator send', 403);
    scope = native ? this.requireNativeFull(scope.scopeKey, event.payload.harness) : this.requireScope(scope.scopeKey);
    if (native && (event.payload.nativeBindingRevision !== scope.updatedAt || event.payload.kind === 'dreaming' || event.payload.deferredId !== undefined || event.payload.oneShotApprovedDigest !== undefined || event.payload.maintenance === true || event.payload.readOnly === true)) {
      throw new AppError('native_full_unavailable', 'Native access binding changed or this is a restricted continuation', 409);
    }
    const approval = event.source === 'approval';
    const workRun = this.workspaces.store.bindApproval(event);
    const workContext = workRun ? this.workspaces.store.start(event) : undefined;
    if (workRun && !workContext) {
      if (approval && typeof event.payload.deferredId === 'string') this.store.invalidateDeferred(event.payload.deferredId);
      return { type: 'run.finished', eventId: event.id, sessionId: session.id, outcome: 'completed', finalText: 'Obsolete or stopped work event retained without starting an executor.' };
    }
    if (event.source === 'workspace' && !workContext) throw new AppError('work_binding', 'Work event has no admitted module assignment', 409);
    const callId = typeof event.payload.deferredId === 'string' ? event.payload.deferredId : undefined;
    const call = callId ? this.store.getDeferred(callId) : undefined;
    if (approval && (!call || call.scopeKey !== scope.scopeKey || call.sessionId !== session.id)) throw new AppError('approval_binding', 'Approval does not match its session', 409);
    if (approval && call!.decision !== 'approved') {
      if (call!.state === 'resolved') this.store.finishDeferred(call!.id);
      return { type: 'run.finished', eventId: event.id, sessionId: session.id, outcome: 'completed', finalText: 'The saved action was rejected or expired. No CLI was started.' };
    }
    const access = runExecuteSchema.shape.access.parse(workContext ? 'worktree' : event.payload.access ?? undefined);
    // The scope may have changed since a full-access turn was queued.
    if (access === 'full') this.checkRunAccess(scope, access, event.payload.isolatedWorktree);
    const dreaming = event.payload.kind === 'dreaming';
    const installed = this.legacy.get<{ harnesses: Array<{ kind: HarnessKind }> }>('runnerHarnesses', scope.deviceId)?.harnesses ?? [];
    const nightly = installed.some(info => info.kind === 'pi') ? 'pi' : 'codex';
    const route = workContext ? this.workspaces.store.route(event.id, this.hub.localHarnessInfo(scope.deviceId, true)?.harnesses ?? [],
      this.config.defaultHarness ?? 'codex', approval ? harnessKindSchema.parse(call!.preview.harness) : session.harness) : undefined;
    const harness = route?.harness ?? harnessKindSchema.parse(event.payload.harness ?? (approval ? call!.preview.harness : undefined) ?? session.harness ?? (dreaming ? nightly : this.config.defaultHarness ?? 'codex'));
    const sameHarness = session.harness === harness;
    const planOnly = workContext?.task.kind === 'planning';
    const incremental = planOnly && this.hub.incrementalPlanningAvailable(scope.deviceId) ? workContext.work.planning?.baseline : undefined;
    const observer = planOnly || !!workContext?.task.reviewFor;
    const alternatives = workContext && event.source === 'workspace' && !session.harness && !session.worktreePath
      && !session.vendorSessionId && mayOfferFailover(workContext.work, workContext.task)
      && this.hub.supportsWorkspaceFailover(scope.deviceId)
      ? this.hub.localHarnessInfo(scope.deviceId, true)?.harnesses.filter(engine =>
        engine !== harness && workContext.work.preferences.allowedHarnesses.includes(engine)) ?? [] : [];
    const handoff = session.harness && !sameHarness ? `Previous engine ${session.harness} left this summary:\n${session.lastSummary ?? 'Read the shared memory and current diff.'}\n\n` : '';
    const memory = await this.memory.read(scope.scopeKey, 'MEMORY.md').catch(() => '');
    // Resolve after asynchronous reads so revocation before dispatch wins.
    // Existing sessions and approval replays never receive new project notes.
    const hints = workContext && !approval && !session.vendorSessionId ? this.workspaces.store.lessons.hints(workContext.work, workContext.task) : [];
    if (hints.length) this.requireScope(scope.scopeKey);
    const prompt = workContext ? workspaceExecutionPrompt(workContext.work, workContext.task, !!incremental, hints) : String(event.payload.text ?? event.payload.prompt ?? 'Continue the saved session.');
    const recaps = dreaming ? this.store.listSessions(scope.scopeKey, 100).filter(item => item.id !== session.id && item.updatedAt >= Date.now() - 86400000).map(item => `${item.harness ?? 'agent'}: ${item.lastSummary ?? ''}`).join('\n\n').slice(0, 32000) : '';
    const draft = this.legacy.get<{ content: string; hash: string }>('runtimeMemoryDrafts', scope.scopeKey);
    let observedMemory: string | undefined;
    // Model and thinking overrides belong to the preferred engine. A module or
    // peer assigned another engine uses that CLI's defaults.
    const turnSettings = route ?? event.payload;
    const token = approval ? this.approvals.claimResume(event) : undefined;
    if (approval && !token) throw new AppError('approval_consumed', 'Approval expired or was already consumed', 409);
    const frame: RunExecute = {
      type: 'run.execute', eventId: event.id, sessionId: session.id, scopeKey: scope.scopeKey, projectSlug: scope.projectId, harness, access,
      model: runExecuteSchema.shape.model.parse(turnSettings.model), thinking: runExecuteSchema.shape.thinking.parse(turnSettings.thinking),
      principal: this.principal(scope), useIsolatedWorktree: workContext ? true : event.payload.isolatedWorktree !== false,
      prompt: `${approval ? 'The human approved exactly one saved action. Retry the previously deferred action; the Runner will verify its digest.\n' : ''}${prompt}\n\n${handoff}${dreaming ? `\nRecent session summaries:\n${recaps}\nNightly memory maintenance: inspect the current shared index and these summaries. Finish with exactly one JSON object {"homeagentMemory":"revised index markdown"}, at most 200 lines and 25 KiB. No shell or file mutations are available; the Runner applies only this bounded index.` : ''}`,
      maxTurns: Math.min(20, this.config.limits.maxTurnsPerRun), timeoutMs: workContext ? this.workspaces.store.run(event.id)!.reservedWallTimeMs ?? this.config.limits.runTimeoutMs : this.config.limits.runTimeoutMs,
      ...(workContext ? { work: {
        workId: workContext.work.id, revision: workContext.work.revision, taskId: workContext.task.id,
        ownerSessionId: workContext.task.ownerSessionId!, executionId: workRun!.executionId ?? workRun!.eventId,
        ...(alternatives.length ? { allowFailover: true as const } : {}),
        parallel: this.legacy.get<Device>('devices', scope.deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_PARALLEL_CAPABILITY) === true,
        maxConcurrentTasks: workContext.work.preferences.maxConcurrentTasks ?? 2,
        baseCommit: workContext.work.base ? String((workContext.work.base.manifest.base as { commitOid: string }).commitOid) : workContext.work.nextBaseCommit,
        ...(planOnly ? { planOnly: true as const, incrementalCandidates: incremental?.modules.map(item => item.id) } : observer ? { reviewOnly: true as const } : {
          automation: workContext.work.preferences.automation, writePaths: plannedWrites(workContext.work, workContext.task),
        }),
        declaredChecks: observer ? [] : workContext.work.acceptanceConditions.flatMap(condition =>
          workContext.task.conditionIds.includes(condition.id) && condition.command && this.config.safeTestAliases?.includes(condition.command.executable) ? [condition.command] : []),
        ...(workContext.work.base ? { base: workContext.work.base } : {}),
        inputs: [...new Map(workspaceDependencies(workContext.work, workContext.task).map(id => workContext.work.outputs![id]!).map(output => [output.commitOid, output])).values()],
        delivery: workContext.work.delivery?.taskId === workContext.task.id,
        ...(workContext.work.delivery?.direct ? { directDelivery: true as const } : {}),
        ...(workContext.task.repair ? { repair: workContext.task.repair } : {}),
      } } : {}),
      readOnly: observer || dreaming || access === 'readonly' || (access === 'worktree' && !scope.allowWrites && !scope.allowExecution),
      ...(sameHarness && session.vendorSessionId ? { vendorSessionId: session.vendorSessionId } : {}),
      ...(session.worktreePath ? { worktreePath: session.worktreePath, branchName: session.branchName } : {}),
      ...(token ? { oneShotApprovedDigest: token } : {}),
      ...(draft ? { memoryIndex: draft.content, replaceMemoryIndex: true } : !session.worktreePath && memory ? { memoryIndex: memory } : {}),
      maintenance: dreaming,
      recentAlerts: this.store.recentAlerts(scope.scopeKey).slice(0, 30).map(item => ({ fingerprint: (item.dedupeKey ?? item.id).slice(0, 256), level: item.kind === 'alert' ? 'warn' as const : 'info' as const, title: String(item.payload.title ?? 'Delivered notification').slice(0, 512) || 'Delivered notification', body: String(item.payload.text ?? item.payload.body ?? 'Notification delivered').slice(0, 2048) || 'Notification delivered', createdAt: item.sentAt ?? item.createdAt })),
    };
    session.harness = harness; session.runnerId = scope.deviceId;
    if (!sameHarness) session.vendorSessionId = undefined;
    this.store.saveSession(session);
    try {
      if (workContext && (this.workspaces.store.require(workContext.work.id).revision !== workContext.work.revision || this.workspaces.store.run(event.id)?.status !== 'running')) throw new AppError('obsolete_work_run', 'Work requirements changed before local dispatch', 409);
      this.runSignals.set(event.id, signal);
      const receipt = await this.hub.executeLocal(scope, frame, message => {
        const current = this.store.getSession(session.id)!;
        if (message.type === 'run.init_ack') {
          current.vendorSessionId = message.vendorSessionId; current.worktreePath = message.worktreePath; current.branchName = message.branchName;
          observedMemory = message.memoryIndex ?? observedMemory;
        } else if (message.type === 'run.progress') {
          if (message.summary) current.lastSummary = message.summary;
          if (message.model) current.model = message.model;
        }
        current.updatedAt = Date.now(); this.store.saveSession(current);
        if (workContext && message.type === 'run.init_ack' && message.workBase) this.workspaces.store.pinBase(event.id, message.workBase);
      }, signal);
      if (receipt.workResult?.affectedTaskIds && !incremental) {
        throw new AppError('planning_binding', 'Incremental selection was not offered to this executor', 409);
      }
      if (receipt.workRetrySafety && workContext && alternatives.length && this.requireScope(scope.scopeKey).updatedAt === scope.updatedAt) {
        const online = this.hub.localHarnessInfo(scope.deviceId, true)?.harnesses ?? [];
        return { ...receipt, failoverOffer: { safety: receipt.workRetrySafety, available: alternatives.filter(engine => online.includes(engine)),
          scopeVersion: scope.updatedAt, preferencesVersion: workContext.work.preferencesVersion ?? 0 } };
      }
      // A read-only observer must not overwrite changes made concurrently by an implementation
      // or consume the operator's pending project-memory draft.
      if (observer) return receipt;
      const index = receipt.memoryIndex ?? observedMemory;
      await this.updateMemory(scope.scopeKey, async () => {
        const currentDraft = this.legacy.get<{ hash: string }>('runtimeMemoryDrafts', scope.scopeKey);
        // A draft saved during this turn belongs to the next run. Keep its
        // Server mirror intact when this older CLI result arrives.
        if (index !== undefined && (!currentDraft || currentDraft.hash === draft?.hash)) await this.memory.write(scope.scopeKey, 'MEMORY.md', index);
        if (draft && currentDraft?.hash === draft.hash && observedMemory === draft.content) this.legacy.delete('runtimeMemoryDrafts', scope.scopeKey);
      });
      return receipt;
    } finally { this.runSignals.delete(event.id); if (token && call) this.store.finishDeferred(call.id); }
  }
  private async updateMemory(scopeKey: string, action: () => Promise<void>) {
    const previous = this.memoryUpdates.get(scopeKey) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    this.memoryUpdates.set(scopeKey, current);
    try { await current; }
    finally { if (this.memoryUpdates.get(scopeKey) === current) this.memoryUpdates.delete(scopeKey); }
  }
  async writeMemory(scopeKey: string, file: string, content: string) {
    await this.updateMemory(scopeKey, async () => {
      await this.memory.write(scopeKey, file, content);
      if (this.localCli && file.toLowerCase() === 'memory.md') this.legacy.put('runtimeMemoryDrafts', scopeKey, { content, hash: hash(content) });
    });
  }
  private async bridge(deviceId: string, request: RunBridgeRequest): Promise<Omit<RunBridgeResponse, 'type' | 'requestId'>> {
    const scope = this.requireScope(request.scopeKey), event = this.store.getEvent(request.eventId), session = this.store.getSession(request.sessionId);
    if (scope.deviceId !== deviceId || !event || event.status !== 'running' || event.scopeKey !== scope.scopeKey || event.sessionId !== request.sessionId || !session || session.scopeKey !== scope.scopeKey || !session.worktreePath) throw new AppError('bridge_binding', 'Bridge request does not belong to an active run', 403);
    const action = request.action;
    const workRun = this.workspaces.store.run(event.id);
    if (workRun) {
      const work = this.workspaces.store.require(workRun.workId);
      if (work.revision !== workRun.revision || workRun.status !== 'running') throw new AppError('obsolete_work_run', 'Requirements changed; this executor can no longer request actions', 409);
      const task = work.tasks.find(item => item.id === workRun.taskId);
      if (!task || task.reviewFor || task.kind === 'planning') {
        return { ok: false, decision: 'deny', message: 'Read-only stages return proposals in the report; bridge actions are unavailable.' };
      }
    }
    if (action.kind === 'ask_permission') {
      if (event.payload.access === 'native_full') return { ok: false, decision: 'deny', message: 'Native turns cannot create approval replays' };
      const response = await this.approvals.ask({ eventId: event.id, sessionId: session.id, scopeKey: scope.scopeKey, harness: session.harness!, worktreePath: session.worktreePath, toolName: action.toolName, toolArgs: action.toolArgs, riskReason: action.riskReason, diffPreview: action.diffPreview }, this.runSignals.get(event.id));
      return { ok: true, decision: response.decision };
    }
    if (workRun) {
      if (action.kind === 'set_followup') throw new AppError('work_event_required', 'Saved work modules resume on evidence, decisions or approvals; repeated model follow-ups are not available', 409);
      if (action.kind === 'delegate_peer') {
        if (!this.legacy.get<Device>('devices', deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_REVIEW_CAPABILITY)
          || !this.hub.localHarnessInfo(deviceId, true)?.harnesses.includes(action.targetHarness)) {
          throw new AppError('review_unavailable', 'Read-only peer reviews require an upgraded Runner and an installed target engine', 409);
        }
        this.workspaces.store.delegatePeer(event.id, action.targetHarness, action.prompt);
        return { ok: true, message: 'Read-only review saved. Dependent modules wait for its verdict; only blocking findings require a correction.' };
      }
    }
    if (action.kind === 'set_followup') {
      try { setFollowup(this.store, scope.scopeKey, session.id, action.delaySec, action.prompt, this.config.limits); }
      catch (error) { this.store.enqueueOutbox({ scopeKey: scope.scopeKey, sessionId: session.id, channel: 'dashboard', kind: 'alert', dedupeKey: `followup-limit:${session.id}`, payload: { text: error instanceof Error ? error.message : 'Follow-up limit reached' } }); throw error; }
    } else if (action.kind === 'delegate_peer') {
      this.store.enqueueEvent({ scopeKey: scope.scopeKey, source: 'peer_handoff', dedupeKey: request.requestId, sessionId: session.id, payload: { text: action.prompt, harness: action.targetHarness } });
    } else this.store.enqueueOutbox({ scopeKey: scope.scopeKey, sessionId: session.id, channel: 'dashboard', kind: action.level === 'info' ? 'outcome' : 'alert', dedupeKey: action.fingerprint ?? null, payload: { title: action.title, text: action.body, level: action.level } });
    return { ok: true };
  }

  private async execute(scope: ScopeBinding, call: ToolCall, signal: AbortSignal) {
    const current = this.requireScope(scope.scopeKey);
    if (stableJson(current) !== stableJson(scope)) throw new AppError('scope_changed', 'Scope permissions changed during the run', 409);
    if (!Object.hasOwn(toolSchemas, call.name)) throw new AppError('unknown_tool', 'Unknown Runner tool');
    if (call.args.deviceId !== undefined && call.args.deviceId !== scope.deviceId || call.args.projectId !== undefined && call.args.projectId !== scope.projectId) {
      throw new AppError('scope_forbidden', 'Tool target differs from the bound workspace', 403);
    }
    if (call.name === 'git_commit' && (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(String(call.args.expectedIndexTree ?? '')) ||
      !(call.args.expectedHead === null || /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(String(call.args.expectedHead ?? ''))) || typeof call.args.expectedBranch !== 'string')) {
      throw new AppError('approval_fence_missing', 'Approved commits require the exact reviewed index tree and HEAD');
    }
    if (['git_fetch', 'git_pull', 'git_push'].includes(call.name) && !/^[a-f0-9]{64}$/.test(String(call.args.expectedRemoteUrlSha256 ?? ''))) {
      throw new AppError('approval_fence_missing', 'Approved network operations require the exact reviewed remote destination');
    }
    if (['git_pull', 'git_push'].includes(call.name) && (!(call.args.expectedHead === null || /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(String(call.args.expectedHead ?? ''))) || typeof call.args.expectedBranch !== 'string')) {
      throw new AppError('approval_fence_missing', 'Approved network mutations require the exact reviewed local branch and HEAD');
    }
    const args = { ...call.args, deviceId: scope.deviceId, projectId: scope.projectId };
    if (scope.worktreeOnly && toolScope(call.name as ToolName) !== 'read') {
      if (typeof call.args.repository === 'string' && call.args.repository !== '.') throw new AppError('worktree_target', 'Autonomous mutations are restricted to the exact bound worktree root');
      if (['run_command', 'start_process', 'start_shell', 'run_shell'].includes(call.name) && call.args.cwd !== undefined && call.args.cwd !== '.') {
        throw new AppError('worktree_target', 'Autonomous commands are restricted to the exact bound worktree root');
      }
      await this.assertWorktree(scope, signal);
    }
    return value(await this.hub.invoke(this.principal(scope), call.name, args, signal, { family: `runtime:${scope.scopeKey}` }));
  }

  private async assertWorktree(scope: ScopeBinding, signal: AbortSignal) {
    const device = this.legacy.get<Device>('devices', scope.deviceId)!;
    const permissions = device.permissions!;
    const projects = permissions.expiresAt && permissions.expiresAt <= Date.now() ? permissions.fallbackProjects : permissions.projects;
    const project = projects.find(candidate => candidate.id === scope.projectId);
    if (!project?.gitCommonDir) throw new AppError('worktree_required', 'Autonomous mutations require a registered linked worktree with gitCommonDir', 403);
    const branches = value(await this.hub.invoke(this.principal(scope), 'git_branches', { deviceId: scope.deviceId, projectId: scope.projectId, requireLinkedWorktree: true }, signal)) as { branch?: string };
    if (!branches.branch || /^(main|master|production|release)$/i.test(branches.branch)) throw new AppError('worktree_required', 'Autonomous mutations require a separate worktree branch', 403);
  }

  private async allowTest(scope: ScopeBinding, call: ToolCall, signal: AbortSignal) {
    if (!scope.allowExecution || !scope.worktreeOnly || !['run_command', 'start_process'].includes(call.name) ||
      typeof call.args.executable !== 'string' || !this.config.safeTestAliases?.includes(call.args.executable) ||
      call.args.cwd !== undefined && call.args.cwd !== '.' || call.args.repository !== undefined && call.args.repository !== '.' ||
      call.args.environment !== undefined || call.args.args !== undefined && (!Array.isArray(call.args.args) || call.args.args.length !== 0)) return false;
    this.requireScope(scope.scopeKey);
    const device = this.legacy.get<Device>('devices', scope.deviceId)!;
    const policy = device.permissions!;
    const project = (policy.expiresAt && policy.expiresAt <= Date.now() ? policy.fallbackProjects : policy.projects).find(project => project.id === scope.projectId);
    if (!project?.commandAliases[call.args.executable]) return false;
    await this.assertWorktree(scope, signal);
    return true;
  }

  private async preview(scope: ScopeBinding, call: ToolCall, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.requireScope(scope.scopeKey);
    const device = this.legacy.get<Device>('devices', scope.deviceId)!;
    const policy = device.permissions!;
    const projects = policy.expiresAt && policy.expiresAt <= Date.now() ? policy.fallbackProjects : policy.projects;
    const project = projects.find(candidate => candidate.id === scope.projectId)!;
    const args = { deviceId: scope.deviceId, projectId: scope.projectId, repository: typeof call.args.repository === 'string' ? call.args.repository : '.' };
    const branchArgs = {
      ...args,
      ...(scope.worktreeOnly ? { requireLinkedWorktree: true } : {}),
      ...(call.name === 'git_commit' ? { approvalIndexTree: true } : {}),
      ...(['git_fetch', 'git_pull', 'git_push'].includes(call.name) ? {
        approvalRemote: typeof call.args.remote === 'string' ? call.args.remote : 'origin', approvalPushUrl: call.name === 'git_push',
      } : {}),
    };
    const snapshot: Record<string, unknown> = {
      scope: { ...scope }, rootHash: hash(project.root), permissionsRevision: policy.revision, tool: call.name, argumentsHash: hash(stableJson(call.args)),
    };
    const branchResult = await this.hub.invoke(this.principal(scope), 'git_branches', branchArgs, signal);
    if (!branchResult.isError) snapshot.git = value(branchResult);
    else if (call.name.startsWith('git_')) throw new AppError('preview_failed', 'Cannot inspect current Git state for approval', 409);
    const paths = new Set<string>();
    for (const key of ['path', 'source', 'destination']) if (typeof call.args[key] === 'string') paths.add(call.args[key] as string);
    for (const key of ['changes', 'files']) if (Array.isArray(call.args[key])) for (const change of call.args[key] as Array<{ path?: unknown }>) if (typeof change.path === 'string') paths.add(change.path);
    if (Array.isArray(call.args.paths)) for (const name of call.args.paths) if (typeof name === 'string') paths.add(name);
    if (call.args.expectedSha256 && typeof call.args.expectedSha256 === 'object') for (const name of Object.keys(call.args.expectedSha256)) paths.add(name);
    if (paths.size > 100) throw new AppError('preview_limit', 'Too many changed paths for an approval preview');
    const fingerprints: Record<string, unknown> = {};
    for (const name of paths) {
      const output = await this.hub.invoke(this.principal(scope), 'read_file', { deviceId: scope.deviceId, projectId: scope.projectId, path: name, length: 1 }, signal);
      if (output.isError) fingerprints[name] = { error: output.structuredContent?.error ?? 'unavailable' };
      else {
        const file = value(output) as { sha256?: string; revision?: string };
        fingerprints[name] = { sha256: file.sha256, revision: file.revision };
      }
    }
    snapshot.files = fingerprints;
    const diff = await this.hub.invoke(this.principal(scope), 'git_diff', { ...args, ...(call.name === 'git_commit' ? { staged: true } : {}) }, signal);
    if (!diff.isError) { const full = String(value(diff)); snapshot.diff = full.slice(0, 24000); snapshot.diffSha256 = hash(full); }
    return snapshot;
  }

  async probe(scope: ScopeBinding, command: ProbeCommand) {
    this.requireScope(scope.scopeKey);
    if (!scope.allowExecution) throw new AppError('probe_forbidden', 'This scope does not permit local probes', 403);
    return this.hub.watchProbe(scope, command);
  }

  private async prepareDreaming(scope: ScopeBinding, event: RuntimeEvent, current: RuntimeSession, signal: AbortSignal) {
    if (event.payload.kind !== 'dreaming') return;
    const entries: string[] = []; let bytes = 0;
    for (const session of this.store.listSessions(scope.scopeKey, 1000).filter(session => session.id !== current.id && session.status === 'idle' && session.updatedAt >= Date.now() - 86400000).slice(0, 100)) {
      signal.throwIfAborted();
      const digest = hash(stableJson(session.messages)), key = `${scope.scopeKey}:${session.id}:${digest}`;
      let recap = this.legacy.get<{ content: string }>('runtimeDreamingArchives', key)?.content;
      if (!recap) {
        const compacted = await this.memory.archiveAndCompact(scope.scopeKey, session);
        recap = compacted[0]?.content.slice(0, 1800) ?? '';
        this.legacy.put('runtimeDreamingArchives', key, { content: recap, at: Date.now() });
      }
      const entry = `## Session ${session.id}\n${recap}`;
      if (bytes + Buffer.byteLength(entry) > 200 * 1024) break;
      entries.push(entry); bytes += Buffer.byteLength(entry);
    }
    const filename = `daily/${new Date().toISOString().slice(0, 10)}.md`;
    await this.memory.write(scope.scopeKey, filename, `# Previous-day session archive index\n\n${entries.join('\n\n') || 'No completed sessions in the previous 24 hours.'}\n`);
    current.messages.push({ role: 'user', content: `Nightly maintenance source: use memory_read to read ${filename}, then the referenced archived session recaps when useful. Preserve current constraints and reconcile only evidence-backed lessons into memory. Only memory tools are available.` });
  }

  ensureDreaming(scope: ScopeBinding) {
    if (!scope.enabled) return;
    const id = `dreaming:${hash(scope.scopeKey).slice(0, 24)}`;
    if (this.store.getTimer(id)) return;
    const cronExpr = `30 ${this.config.dreamingHour} * * *`;
    this.store.putTimer({ id, scopeKey: scope.scopeKey, kind: 'dreaming', cronExpr, intervalSec: null, sessionId: null, precheck: null, lastHash: null,
      nextRunAt: nextCronRun(cronExpr, Date.now()), prompt: 'Review the archived session recaps and memory from the previous day. Use memory_read and memory_write to reconcile contradictions and retain useful lessons. Keep MEMORY.md within its limits. Do not execute Runner tools. Finish silently unless a human decision is needed.', enabled: true, followupDepth: 0 });
  }

  runnerFailure(deviceId: string, projectId: string, jobId: string, _eventId: string): 'accepted' | 'ignored' {
    if (!this.config.enabled || !this.configured) return 'ignored';
    const scope = this.store.listScopes().find(item => item.deviceId === deviceId && item.projectId === projectId && item.enabled);
    if (!scope) return 'ignored';
    const job = this.hub.jobMirror.get(deviceId, jobId);
    if (!job || job.projectId !== projectId || job.assist || !job.finished) return 'ignored';
    this.store.enqueueEvent({ scopeKey: scope.scopeKey, source: 'runner', dedupeKey: `${deviceId}:${jobId}`, sessionId: null,
      payload: { text: `Runner process ${jobId} failed${job.exitCode === null || job.exitCode === undefined ? '' : ` with exit code ${job.exitCode}`}. Raw process output is not included. Report the failure and ask before retrying or mutating state.`, jobId, event: 'runner.process_failed', exitCode: job.exitCode ?? null } });
    return 'accepted';
  }

  async close() {
    this.closed = true; this.store.off('event', this.wake); clearInterval(this.housekeeping);
    this.approvals.close();
    await Promise.all([this.timers.close(), this.outbox.close(), this.worker.close()]);
  }
}
