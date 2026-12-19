import { assistFeature, type AssistCleanup } from '../shared/assist.js';
import { AssistConsent } from './assist-consent.js';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { AppError, MAX_FRAME, RUNNER_PROTOCOL, VERSION, relayMessageSchema, result, runtimeEventSchema, type JobView, type LlmGenerateMessage, type Principal, type RuntimeEventMessage, type WatchProbeMessage } from '../shared/protocol.js';
import type { RemotePermissions } from '../shared/permissions.js';
import { randomUUID } from 'node:crypto';
import { toolSchemas } from '../shared/tools.js';
import type { RunnerConfig } from './config.js';
import type { Credential } from './credentials.js';
import { Tools } from './tools.js';
import { RunnerLock } from './lock.js';
import { RunnerPermissions } from './permissions.js';
import { assertBackgroundAccess, backgroundErrorCode, createBackgroundInvoker, runWatchProbe } from './watch-probe.js';
import { ClaudeCliBridge } from './cli-bridge.js';
import { HarnessRuntime, assertNativeFullAccessPolicy, type HarnessRuntimeOptions } from './harness-runtime.js';
import { LOCAL_WORKSPACE_PARALLEL_CAPABILITY, workspaceParallelCompatible, LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY, LOCAL_WORKSPACE_DIRECT_CAPABILITY, LOCAL_WORKSPACE_METRICS_CAPABILITY, LOCAL_WORKSPACE_FAILURE_CAPABILITY, LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_MODEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, serverToRunnerV2Schema, type RunExecute, type RunnerToServerMsg } from '../shared/protocol-v2.js';
import { workFailureFromError } from '../shared/workspace-failure.js';
import { LOCAL_WORKSPACE_FAILOVER_CAPABILITY } from '../shared/protocol-v2.js';

// Capture local trust once when the Runner process starts. Later environment or
// remote policy changes cannot opt an already running process into native mode.
const nativeFullAccessAtStartup = process.env.HOMEAGENT_RUNNER_NATIVE_FULL_ACCESS === '1';

export type AgentState = 'unpaired' | 'connecting' | 'connected' | 'reconnecting' | 'stopped';
export interface AgentInfo { workspaces?: number }

/** Count only distinct IDs in the effective server policy; malformed payloads have no usable workspaces. */
export function countAuthorizedWorkspaces(policy: unknown, now: number): number {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return 0;
  const { projects, expiresAt, fallbackProjects } = policy as { projects?: unknown; expiresAt?: unknown; fallbackProjects?: unknown };
  if (!Array.isArray(projects)) return 0;
  const selected = typeof expiresAt === 'number' && expiresAt <= now ? fallbackProjects : projects;
  if (!Array.isArray(selected)) return 0;
  const ids = selected.flatMap(project => project && typeof project === 'object' && typeof project.id === 'string' && project.id ? [project.id as string] : []);
  return new Set(ids).size;
}

export class Agent {
  readonly tools: Tools;
  private socket?: WebSocket;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private attempt = 0;
  private active = new Map<string, { controller: AbortController; done: Promise<unknown>; authorizationId?: string; localFrame?: RunExecute }>();
  private permissions: RunnerPermissions;
  private permissionsReady = false;
  private requestedRevision = -1;
  private lock: RunnerLock;
  private instanceId = randomUUID();
  private ready = false;
  private syncing = false;
  private snapshot?: Promise<void>;
  private dirty = new Map<string, JobView>();
  private flushTimer?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private assistStopping?: Promise<void>;
  private auditBytes = 0;
  private authorizations = new Map<string, number>();
  private failures = new Map<string, { eventId: string; job: JobView; lastSentAt?: number }>();
  private cli: ClaudeCliBridge;
  private runtimeEventsEnabled = false;
  private harness: HarnessRuntime;
  private localHarnessEnabled = false;
  private modelReportingEnabled = false;
  private turnSettingsEnabled = false;
  private nativeFullAccessEnabled = false;
  private workspaceParallelEnabled = false;
  private workspaceReviewEnabled = false;
  private workspacePlanningEnabled = false;
  private workspaceMetricsEnabled = false;
  private workspaceFailuresEnabled = false;
  private readonly nativeFullAccessOptedIn = nativeFullAccessAtStartup;
  private harnessDiscovery?: ReturnType<HarnessRuntime['installed']>;
  private workspaceSet?: string;
  private workspacePolicy?: RemotePermissions;
  constructor(readonly config: RunnerConfig, readonly credential: Credential, private log: (message: string) => void = console.log, private onState: (state: AgentState, detail?: string) => void = () => {}, readonly consent?: AssistConsent, harnessOptions?: HarnessRuntimeOptions, private onInfo?: (info: AgentInfo) => void) {
    if (credential.server !== config.server) throw new AppError('server_changed', 'Credential server mismatch');
    config.projects = [];
    this.lock = new RunnerLock(config.stateDir);
    try { this.tools = new Tools(config, credential.deviceId, consent); }
    catch (error) { this.lock.close(); throw error; }
    this.cli = new ClaudeCliBridge(config);
    this.harness = new HarnessRuntime(config, frame => this.assertHarness(frame), harnessOptions);
    for (const pending of this.tools.processes.pendingFailureEvents()) this.failures.set(pending.job.id, pending);
    this.permissions = new RunnerPermissions(config, this.tools, async () => {
      this.permissionsReady = false;
      for (const call of this.active.values()) call.controller.abort();
      await Promise.all([...this.active.values()].map(call => call.done.catch(() => {})));
    }, (revision, error) => this.reportPermissions(revision, error), consent);
    consent?.arm(() => { queueMicrotask(() => { void this.stopAssist('local_expiry_or_stop').catch(error => this.log(`协助任务清理失败：${String(error)}`)); }); });
    this.tools.processes.on('change', job => {
      this.dirty.set(job.id, job);
      if (!this.consent && !job.assist && job.state === 'failed' && job.finished) {
        // Spawn errors become failed before close persists the completed receipt.
        const pending = this.tools.processes.pendingFailureEvents().find(pending => pending.job.id === job.id);
        if (pending) this.failures.set(job.id, { ...this.failures.get(job.id), ...pending });
      }
      if (!this.flushTimer) this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flushJobs(); }, 250).unref();
    });
  }
  /** Share one discovery result with startup displays and runner.hello. Callers handle discovery failures. */
  installedHarnesses() {
    if (this.harnessDiscovery) return this.harnessDiscovery;
    const discovery = Promise.resolve().then(() => this.harness.installed());
    this.harnessDiscovery = discovery;
    void discovery.catch(() => { if (this.harnessDiscovery === discovery) this.harnessDiscovery = undefined; });
    return discovery;
  }
  start() { this.connect(); }
  async stopAssist(reason = 'local_stop') {
    if (!this.consent) return this.close();
    if (this.assistStopping) return this.assistStopping;
    this.permissionsReady = false; this.stopped = true;
    this.consent.revoke();
    for (const call of this.active.values()) call.controller.abort();
    this.assistStopping = (async () => {
      let cleanup: AssistCleanup = 'confirmed';
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([this.tools.processes.stopAllAndWait(), this.tools.git.stopAllAndWait(), Promise.all([...this.active.values()].map(call => call.done.catch(() => {})))]),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Task cleanup has not been confirmed')), 12000); }),
        ]);
      } catch (error) { cleanup = 'failed'; this.log(`新操作已封锁，停止尚未确认：${String(error)}`); }
      finally { if (timer) clearTimeout(timer); }
      const session = this.consent!.identity();
      if (this.socket?.readyState === WebSocket.OPEN) {
        let reportTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            this.sendSnapshot(this.socket, true),
            new Promise<never>((_resolve, reject) => { reportTimer = setTimeout(() => reject(new Error('Final task report timed out')), 2000); }),
          ]);
        } catch { this.socket?.terminate(); }
        finally { if (reportTimer) clearTimeout(reportTimer); }
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'assist_ended', sessionId: session.sessionId, localConsentRevision: session.localConsentRevision, cleanup, reason }));
      }
      this.onState('stopped', cleanup === 'confirmed' ? '协助已结束，托管任务已停止' : '访问已封锁，停止未确认');
      if (cleanup === 'confirmed') this.socket?.close(1000, 'Assistance ended');
      else this.assistStopping = undefined;
    })();
    return this.assistStopping;
  }
  private projectViews() {
    return this.config.projects.map(({ id, name, readOnly, commands, allowGitWrite, allowGitNetwork, allowGitPush, commandMode, filesystemScope, commandAliases, environmentProfiles }) => ({ id, name, readOnly, commands, allowGitWrite, allowGitNetwork, allowGitPush, commandMode, filesystemScope, commandAliasNames: Object.keys(commandAliases), environmentNames: Object.keys(environmentProfiles) }));
  }
  private reportWorkspaces() {
    // Report applied authority: expiration can finish before Date.now() reaches its deadline.
    const workspaces = Object.fromEntries(this.config.projects.map(project => [project.id, project.root]));
    const current = JSON.stringify(Object.entries(workspaces).sort(([left], [right]) => left.localeCompare(right)));
    if (current === this.workspaceSet) return;
    this.workspaceSet = current;
    this.onInfo?.({ workspaces: Object.keys(workspaces).length });
  }
  private reportPermissions(revision: number, error?: string) {
    if (revision !== this.requestedRevision) return;
    this.permissionsReady = !error;
    if (!error && this.workspacePolicy?.revision === revision) this.reportWorkspaces();
    if (error) this.log(`设备权限应用失败：${error}`);
    else this.log(this.config.projects.length
      ? `当前生效项目目录（权限版本 ${revision}）：\n${this.config.projects.map(project => `  ${project.id}: ${project.root}`).join('\n')}`
      : '尚未配置项目目录，请在网页端为此设备添加项目。');
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'permissions_applied', revision, projects: this.projectViews(), ...(error ? { error: error.slice(0, 512) } : {}) }));
    if (!error && this.localHarnessEnabled) this.sendHarnessHello();
  }
  private applyPermissions(policy: RemotePermissions) {
    this.workspacePolicy = policy;
    this.requestedRevision = policy.revision; this.permissionsReady = false;
    void this.permissions.apply(policy).then(() => this.reportPermissions(policy.revision)).catch(error => this.reportPermissions(policy.revision, error instanceof Error ? error.message : 'Permission update failed'));
  }
  private connect() {
    if (this.stopped) return;
    this.onState('connecting');
    const url = new URL('/runner', this.config.server); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${this.credential.token}`, 'X-Device-ID': this.credential.deviceId }, maxPayload: MAX_FRAME, perMessageDeflate: false, handshakeTimeout: 15000, followRedirects: false });
    this.socket = socket;
    const resetWatchdog = () => {
      if (this.watchdog) clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => socket.terminate(), 45000).unref();
    };
    socket.on('open', () => {
      resetWatchdog();
      socket.send(JSON.stringify({
        type: 'hello', protocol: RUNNER_PROTOCOL, name: this.config.name, platform: `${process.platform}/${process.arch}`, version: VERSION,
        instanceId: this.instanceId, capabilities: [...Object.keys(toolSchemas), ...(!this.consent ? ['watch_probe', 'runtime_authorizations', 'runtime_event_ack', LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY, LOCAL_WORKSPACE_DIRECT_CAPABILITY, LOCAL_WORKSPACE_FAILOVER_CAPABILITY, LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, ...(this.nativeFullAccessOptedIn ? [LOCAL_HARNESS_NATIVE_FULL_CAPABILITY] : []), ...(this.config.cliExecutable ? ['llm_generate'] : [])] : [])],
        projects: [],
        ...(this.consent ? { assist: { feature: assistFeature(this.consent.snapshot()), sessionId: this.consent.identity().sessionId } } : {}),
      }));
    });
    socket.on('ping', resetWatchdog);
    socket.on('message', raw => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (typeof parsed.type === 'string' && parsed.type.startsWith('run.')) {
          if (this.consent || !this.ready || !this.localHarnessEnabled) throw new Error('Local harness was not negotiated');
          const message = serverToRunnerV2Schema.parse(parsed);
          if (message.type === 'run.bridge_response') this.harness.respond(message);
          else if (message.type === 'run.cancel') this.active.get(message.eventId)?.controller.abort();
          else this.localHarnessCall(socket, message);
          return;
        }
        const message = relayMessageSchema.parse(parsed);
        if (message.type === 'assist_welcome' || message.type === 'assist_multi_welcome') {
          if (!this.consent || this.ready || message.feature !== assistFeature(this.consent.snapshot()) || JSON.stringify(message.descriptor) !== JSON.stringify(this.consent.identity())) throw new Error('Local assistance identity mismatch');
          this.ready = true;
          this.consent.assertAlive();
          this.workspacePolicy = this.consent.validatePermissions(message.permissions);
          void this.permissions.apply(this.workspacePolicy).then(() => {
            this.consent!.assertAlive();
            this.requestedRevision = message.permissions.revision;
            this.reportPermissions(message.permissions.revision);
            this.permissionsReady = false;
            socket.send(JSON.stringify({ type: 'assist_approved', sessionId: message.descriptor.sessionId, localConsentRevision: message.descriptor.localConsentRevision }));
            void this.sendSnapshot(socket).catch(() => socket.terminate());
          }).catch(() => { void this.stopAssist('invalid_server_policy'); });
          return;
        }
        if (message.type === 'assist_active') {
          const identity = this.consent?.identity();
          if (!identity || message.sessionId !== identity.sessionId || message.localConsentRevision !== identity.localConsentRevision) throw new Error('Unexpected assistance activation');
          this.consent!.activate(); this.permissionsReady = true;
          this.onState('connected', `协助至 ${new Date(identity.approval.expiresAt).toLocaleTimeString()}`); return;
        }
        if (message.type === 'assist_stop') {
          if (!this.consent || message.sessionId !== this.consent.identity().sessionId) throw new Error('Unexpected assistance stop');
          // An echoed stop must not race the next local cleanup retry.
          if (!this.stopped) void this.stopAssist(message.reason); return;
        }
        if (this.consent && message.type === 'authorization_changed') {
          if (message.authorizationId === this.consent.identity().authorizationId) void this.stopAssist('authorization_changed');
          return;
        }
        if (this.consent && ['welcome', 'permissions'].includes(message.type)) { void this.stopAssist('unexpected_authority_change'); return; }
        if (message.type === 'welcome') {
          if (this.ready || message.deviceId !== this.credential.deviceId) throw new Error('Unexpected device welcome');
          this.ready = true; this.attempt = 0;
          this.localHarnessEnabled = !!message.runtimeFeatures?.includes(LOCAL_HARNESS_CAPABILITY);
          this.workspaceParallelEnabled = this.localHarnessEnabled && !!message.runtimeFeatures?.includes(LOCAL_WORKSPACE_PARALLEL_CAPABILITY);
          this.workspaceReviewEnabled = this.workspaceParallelEnabled && !!message.runtimeFeatures?.includes(LOCAL_WORKSPACE_REVIEW_CAPABILITY);
          this.workspacePlanningEnabled = this.workspaceParallelEnabled && !!message.runtimeFeatures?.includes(LOCAL_WORKSPACE_PLANNING_CAPABILITY);
          this.workspaceMetricsEnabled = this.workspaceParallelEnabled && !!message.runtimeFeatures?.includes(LOCAL_WORKSPACE_METRICS_CAPABILITY);
          this.workspaceFailuresEnabled = this.workspaceParallelEnabled && !!message.runtimeFeatures?.includes(LOCAL_WORKSPACE_FAILURE_CAPABILITY);
          this.modelReportingEnabled = this.localHarnessEnabled && !!message.runtimeFeatures?.includes(LOCAL_HARNESS_MODEL_CAPABILITY);
          this.turnSettingsEnabled = this.localHarnessEnabled && !!message.runtimeFeatures?.includes(LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY);
          this.nativeFullAccessEnabled = this.turnSettingsEnabled && this.nativeFullAccessOptedIn && !!message.runtimeFeatures?.includes(LOCAL_HARNESS_NATIVE_FULL_CAPABILITY);
          this.workspacePolicy = message.permissions;
          this.authorizations = new Map(message.authorizations.map(authorization => [authorization.id, authorization.revision]));
          void this.tools.processes.syncAuthorizations(message.authorizations).then(() => {
            if (!this.ready || this.socket !== socket) return;
            this.applyPermissions(message.permissions);
          }).catch(() => socket.terminate());
          this.log(`Runner connected · ${message.deviceId} · v${VERSION}`);
          this.onState('connected', message.deviceId.slice(0, 8));
          void this.sendSnapshot(socket).catch(() => socket.terminate()); return;
        }
        if (!this.ready) throw new Error('Welcome required');
        if (message.type === 'cancel') { this.active.get(message.id)?.controller.abort(); return; }
        if (message.type === 'runtime_event_ack') {
          if (this.consent || !this.runtimeEventsEnabled) throw new Error('Runtime acknowledgement requires current ordinary runtime support');
          this.tools.processes.acknowledgeFailure(message.eventId);
          for (const [id, pending] of this.failures) if (pending.eventId === message.eventId) this.failures.delete(id);
          return;
        }
        if (message.type === 'permissions') { this.applyPermissions(message.permissions); return; }
        if (message.type === 'authorization_changed') {
          this.authorizations.delete(message.authorizationId);
          this.cli.revokeAuthorization(message.authorizationId);
          for (const call of this.active.values()) if (call.authorizationId === message.authorizationId) call.controller.abort();
          void this.tools.processes.stopAuthorization(message.authorizationId).catch(error => this.log(`Authorization job stop failed: ${String(error)}`));
          return;
        }
        if (message.type === 'runtime_authorizations') {
          if (this.consent) throw new AppError('assist_forbidden', 'Assist cannot register background authorizations');
          this.runtimeEventsEnabled = true;
          const current = new Map(message.authorizations.map(authorization => [authorization.id, authorization.revision]));
          for (const [id, revision] of this.authorizations) {
            if (!id.startsWith('runtime:')) continue;
            if (current.get(id) !== revision) {
              this.cli.revokeAuthorization(id);
              for (const call of this.active.values()) if (call.authorizationId === id) call.controller.abort();
              void this.tools.processes.stopAuthorization(id).catch(() => this.log('Runtime authorization process cleanup failed'));
            }
            this.authorizations.delete(id);
          }
          for (const [id, revision] of current) this.authorizations.set(id, revision);
          this.flushJobs();
          return;
        }
        if (message.type === 'watch_probe' || message.type === 'llm_generate') {
          if (!this.consent) this.runtimeEventsEnabled = true;
          this.backgroundCall(socket, message); return;
        }
        if (!this.permissionsReady) {
          socket.send(JSON.stringify({ type: 'result', id: message.id, result: result({ error: 'permissions_updating', message: 'Device permissions are being applied; retry after the Dashboard shows applied.' }, true) })); return;
        }
        if (this.active.has(message.id) || this.active.size >= 32) { socket.close(4400, 'Duplicate call or concurrency limit'); return; }
        if (message.principal.devices && !message.principal.devices.includes(this.credential.deviceId)) { socket.close(4400, 'Device grant mismatch'); return; }
        const callStarted = Date.now();
        try { this.consent?.assertCall(message.principal); }
        catch { socket.send(JSON.stringify({ type: 'result', id: message.id, result: result({ error: 'assist_forbidden', message: 'Call is outside local consent' }, true) })); return; }
        const controller = new AbortController();
        const deadline = Math.min(message.principal.authorizationExpiresAt ?? Infinity, this.tools.policy.expiresAt ?? Infinity, this.consent?.deadline(message.principal) ?? Infinity);
        const leaseTimer = Number.isFinite(deadline) ? setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now())).unref() : undefined;
        if (deadline <= Date.now()) controller.abort();
        const done = this.tools.invoke(message.tool, message.args, message.principal, controller.signal).then(async output => {
          if (this.consent) {
            const entry = JSON.stringify({ at: callStarted, sessionId: this.consent.identity().sessionId, tool: message.tool, argsHash: this.consent.auditHash(message.args), status: output.isError ? 'error' : 'ok', durationMs: Date.now() - callStarted }) + '\n';
            if (this.auditBytes + Buffer.byteLength(entry) <= 1024 * 1024) { this.auditBytes += Buffer.byteLength(entry); await appendFile(path.join(this.config.stateDir, 'assist-audit.jsonl'), entry, { mode: 0o600 }); }
            this.log(`${message.tool} · ${output.isError ? '拒绝/失败' : '完成'}`);
            try { this.consent.assertCall(message.principal); } catch { output = result({ error: 'assist_ended', message: 'Session ended; result content withheld' }, true); }
          }
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'result', id: message.id, result: output }));
        }).finally(() => { if (leaseTimer) clearTimeout(leaseTimer); this.active.delete(message.id); });
        this.active.set(message.id, { controller, done, authorizationId: message.principal.authorizationId });
      } catch { socket.close(4400, 'Invalid relay frame'); }
    });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      if (response.statusCode === 401) {
        this.stopped = true; this.log('设备凭据被拒绝。请检查撤销状态；需要时显式重新配对。');
        void this.close().catch(error => this.log(`Runner shutdown failed: ${String(error)}`));
      }
      if (response.statusCode === 403) void this.tools.processes.stopAll().catch(error => this.log(`Process stop failed: ${String(error)}`));
      socket.terminate();
    });
    socket.on('error', () => { /* Reconnect on close; never log request headers or credentials. */ });
    socket.on('close', code => {
      if (this.consent) { this.stopped = true; void this.stopAssist('disconnected'); }
      if (this.watchdog) clearTimeout(this.watchdog);
      this.ready = false; this.syncing = false;
      this.runtimeEventsEnabled = false;
      this.localHarnessEnabled = false;
      this.modelReportingEnabled = false;
      this.turnSettingsEnabled = false;
      this.nativeFullAccessEnabled = false;
      this.workspaceParallelEnabled = false;
      this.workspaceReviewEnabled = false;
      this.workspacePlanningEnabled = false;
      this.workspaceMetricsEnabled = false;
      this.workspaceFailuresEnabled = false;
      this.authorizations.clear();
      this.permissionsReady = false;
      void this.tools.processes.stopTemporaryAuthorizations().catch(error => this.log(`Temporary authorization shutdown failed: ${String(error)}`));
      void this.permissions.reset().catch(error => this.log(`Permission reset failed: ${String(error)}`));
      for (const call of this.active.values()) call.controller.abort();
      if (code === 4401 || code === 4000) {
        this.stopped = true;
        this.log(code === 4401 ? '设备已撤销，请重新配对。' : '设备连接已被另一 Runner 替换，停止本实例以避免重复执行。');
        void this.close().catch(error => this.log(`Runner shutdown failed: ${String(error)}`));
      }
      if (code === 4403) void this.tools.processes.stopAll().catch(error => this.log(`Process stop failed: ${String(error)}`));
      if (!this.stopped) {
        const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5)) + Math.random() * 500;
        this.log(`Runner disconnected; reconnecting in ${Math.round(delay / 1000)}s`);
        this.onState('reconnecting', `${Math.ceil(delay / 1000)}s`);
        this.retry = setTimeout(() => this.connect(), delay);
      } else this.onState('stopped');
    });
  }
  private sendHarnessHello() {
    const socket = this.socket;
    if (!socket) return;
    const canSend = () => this.socket === socket && socket.readyState === WebSocket.OPEN && this.ready && this.permissionsReady && this.localHarnessEnabled;
    void this.installedHarnesses().then(async harnesses => {
      if (!canSend()) return;
      const models = this.turnSettingsEnabled
        ? (await Promise.all(harnesses.map(({ kind }) => this.harness.listModels(kind, harnesses)))).flat().slice(0, 200)
        : [];
      if (canSend()) socket.send(JSON.stringify({
        type: 'runner.hello', runnerId: this.credential.deviceId, platform: process.platform, harnesses,
        workspaces: Object.fromEntries(this.config.projects.map(project => [project.id, project.root])),
        ...(models.length ? { models } : {}),
      }));
    }).catch(() => { /* Startup callers own discovery diagnostics; discovery never blocks the connection. */ });
  }
  private assertHarness(frame: RunExecute) {
    const principal = frame.principal;
    if (this.consent || principal.assist || !this.ready || !this.permissionsReady || this.stopped) throw new AppError('permissions_updating', 'Local CLI permission is unavailable', 403);
    if (principal.authorizationId !== `runtime:${frame.scopeKey}` || this.authorizations.get(principal.authorizationId) !== principal.authorizationRevision) throw new AppError('authorization_revoked', 'Local CLI authorization is stale', 403);
    if (principal.devices?.length !== 1 || principal.devices[0] !== this.credential.deviceId || principal.projects?.length !== 1 || principal.projects[0] !== frame.projectSlug || principal.projectGrants?.[this.credential.deviceId]?.length !== 1 || principal.projectGrants[this.credential.deviceId]![0] !== frame.projectSlug) throw new AppError('forbidden', 'Local CLI requires one exact device/project binding', 403);
    const project = this.tools.policy.project(frame.projectSlug, principal, 'read', this.credential.deviceId);
    this.tools.policy.check(project);
    if (frame.work && (!this.workspaceParallelEnabled || frame.work.ownerSessionId !== frame.sessionId || !frame.useIsolatedWorktree || (frame.access ?? 'worktree') !== 'worktree' || frame.maintenance)) throw new AppError('workspace_binding', 'Workspace turns require negotiated isolated task ownership', 403);
    if (frame.work?.reviewOnly && !this.workspaceReviewEnabled) throw new AppError('review_unavailable', 'Peer reviews require negotiated read-only review support', 403);
    if ((frame.work?.planOnly || frame.work?.writePaths) && !this.workspacePlanningEnabled) throw new AppError('planning_unavailable', 'Planning and scoped outputs require negotiated support', 403);
    if (frame.access === 'native_full') {
      if (!this.nativeFullAccessOptedIn || !this.turnSettingsEnabled || !this.nativeFullAccessEnabled) throw new AppError('native_full_unavailable', 'Native full access requires local startup opt-in and negotiated Server support', 403);
      assertNativeFullAccessPolicy(frame, project);
    }
    return project;
  }
  private localHarnessCall(socket: WebSocket, frame: RunExecute) {
    const send = (message: RunnerToServerMsg) => { if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    const failure = (error: unknown) => frame.work && this.workspaceFailuresEnabled ? { workFailure: workFailureFromError(error) } : {};
    try { this.assertHarness(frame); }
    catch (error) { send({ type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId, outcome: 'failed', finalText: '', ...failure(error), error: error instanceof Error ? error.message : 'Permission denied' }); return; }
    if (this.active.has(frame.eventId) || this.active.size >= 32) { socket.close(4400, 'Duplicate local run or concurrency limit'); return; }
    const controller = new AbortController();
    const deadline = Math.min(frame.principal.authorizationExpiresAt ?? Infinity, frame.principal.credentialExpiresAt ?? Infinity, this.tools.policy.expiresAt ?? Infinity);
    const timer = Number.isFinite(deadline) ? setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now())).unref() : undefined;
    if (deadline <= Date.now()) controller.abort();
    // Cancellation can settle the Server's event before the old CLI tree has
    // finished stopping. Keep subsequent turns behind its complete local cleanup.
    const scopeCalls = [...this.active.values()].filter(call => call.authorizationId === frame.principal.authorizationId);
    const cap = frame.work?.parallel && this.workspaceParallelEnabled ? frame.work.maxConcurrentTasks : 1;
    const preceding = scopeCalls.filter(call => call.controller.signal.aborted || !call.localFrame || !workspaceParallelCompatible(frame, call.localFrame) || scopeCalls.length >= cap).map(call => call.done);
    const done = Promise.allSettled(preceding).then(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) controller.abort();
      controller.signal.throwIfAborted();
      this.assertHarness(frame);
      return this.harness.execute(frame, send, controller.signal, this.modelReportingEnabled, this.nativeFullAccessEnabled,
        { metrics: this.workspaceMetricsEnabled, failures: this.workspaceFailuresEnabled });
    }).then(send).catch(error => send({ type: 'run.finished', eventId: frame.eventId, sessionId: frame.sessionId, ...failure(error),
      outcome: controller.signal.aborted ? 'cancelled' : 'failed', finalText: '',
      error: controller.signal.aborted ? 'Local CLI was cancelled' : 'Local CLI admission or cleanup failed',
    })).finally(() => { clearTimeout(timer); this.active.delete(frame.eventId); });
    this.active.set(frame.eventId, { controller, done, authorizationId: frame.principal.authorizationId, localFrame: frame });
  }
  private assertBackgroundPrincipal(principal: Principal, projectId: string) {
    if (this.consent || principal.assist) throw new AppError('assist_forbidden', 'Assist cannot execute background requests');
    if (!this.ready || !this.permissionsReady || this.stopped) throw new AppError('permissions_updating', 'Runner permissions are unavailable');
    assertBackgroundAccess(principal, this.credential.deviceId, projectId, ['run_command', 'wait_process', 'stop_process']);
    const revision = principal.authorizationId ? this.authorizations.get(principal.authorizationId) : undefined;
    if (revision === undefined) throw new AppError('authorization_revoked', 'Background authorization is not registered');
    if (principal.authorizationRevision !== revision) throw new AppError('stale_authorization', 'Background authorization revision is stale');
    // Check the actual current project before any process admission or result release.
    this.tools.policy.project(projectId, principal, 'execute', this.credential.deviceId);
    this.tools.policy.check();
  }
  private backgroundCall(socket: WebSocket, message: WatchProbeMessage | LlmGenerateMessage) {
    const failure = (error: unknown) => message.type === 'watch_probe'
      ? { type: 'watch_probe_result', id: message.id, hash: '', error: backgroundErrorCode(error) }
      : { type: 'llm_result', id: message.id, text: '', error: backgroundErrorCode(error) };
    const send = (frame: unknown) => { if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame)); };
    try {
      this.assertBackgroundPrincipal(message.principal, message.projectId);
      if (message.type === 'llm_generate') assertBackgroundAccess(message.principal, this.credential.deviceId, message.projectId, ['write_process_input']);
    } catch (error) { send(failure(error)); return; }
    if (this.active.has(message.id) || this.active.size >= 32) { socket.close(4400, 'Duplicate call or concurrency limit'); return; }
    const controller = new AbortController();
    const deadline = Math.min(message.principal.authorizationExpiresAt ?? Infinity, message.principal.credentialExpiresAt ?? Infinity, this.tools.policy.expiresAt ?? Infinity);
    const leaseTimer = Number.isFinite(deadline) ? setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now())).unref() : undefined;
    if (deadline <= Date.now()) controller.abort();
    const invoker = createBackgroundInvoker(this.tools, this.credential.deviceId, (principal, projectId) => this.assertBackgroundPrincipal(principal, projectId), message.type !== 'llm_generate');
    const done = Promise.resolve().then(async () => {
      const output = message.type === 'watch_probe'
        ? { type: 'watch_probe_result', id: message.id, ...await runWatchProbe(invoker, message, controller.signal) }
        : { type: 'llm_result', id: message.id, ...await this.cli.generate(invoker, message, controller.signal) };
      if (controller.signal.aborted) throw new AppError('cancelled', 'Background request cancelled');
      this.assertBackgroundPrincipal(message.principal, message.projectId);
      send(output);
    }).catch(error => send(failure(error))).finally(() => {
      if (leaseTimer) clearTimeout(leaseTimer);
      this.active.delete(message.id);
    });
    this.active.set(message.id, { controller, done, authorizationId: message.principal.authorizationId });
  }
  private async sendSnapshot(socket: WebSocket, final = false) {
    const sending = (this.snapshot ?? Promise.resolve()).catch(() => {}).then(() => this.writeSnapshot(socket, final));
    this.snapshot = sending;
    try { await sending; } finally { if (this.snapshot === sending) this.snapshot = undefined; }
  }
  private async writeSnapshot(socket: WebSocket, final: boolean) {
    this.syncing = true;
    const jobs = this.tools.processes.snapshot(), snapshotId = randomUUID();
    this.dirty.clear();
    try {
      for (let offset = 0, page = 0; offset < jobs.length || page === 0; offset += 100, page++) {
        if (this.socket !== socket || !this.ready || socket.readyState !== WebSocket.OPEN || (this.stopped && !final)) return;
        await new Promise<void>((resolve, reject) => socket.send(JSON.stringify({ type: 'jobs_snapshot', snapshotId, page, done: offset + 100 >= jobs.length, jobs: jobs.slice(offset, offset + 100) }), error => error ? reject(error) : resolve()));
      }
    } finally {
      if (this.socket === socket) { this.syncing = false; this.flushJobs(); }
    }
  }
  private flushJobs() {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.ready || this.syncing || this.stopped) return;
    for (const [id, job] of this.dirty) {
      if (socket.bufferedAmount > MAX_FRAME * 2) { socket.terminate(); return; }
      socket.send(JSON.stringify({ type: 'job_update', job }), error => { if (error) socket.terminate(); });
      this.dirty.delete(id);
    }
    // Old protocol-v2 Servers have strict frame parsers. A runtime frame from
    // this connection is the acknowledgement that they support failure events.
    if (!this.runtimeEventsEnabled) return;
    for (const [id, pending] of this.failures) {
      if (!pending.job.finished) continue;
      if (pending.lastSentAt && Date.now() - pending.lastSentAt < 1000) continue;
      if (socket.bufferedAmount > MAX_FRAME * 2) { socket.terminate(); return; }
      socket.send(JSON.stringify(processFailureEvent(pending.job, pending.eventId)), error => { if (error) socket.terminate(); });
      pending.lastSentAt = Date.now();
    }
    if (this.failures.size && !this.flushTimer) this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flushJobs(); }, 1000).unref();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (this.consent) await this.stopAssist('local_exit');
      this.stopped = true; this.ready = false;
      this.consent?.close();
      this.onState('stopped');
      if (this.retry) clearTimeout(this.retry);
      if (this.watchdog) clearTimeout(this.watchdog);
      if (this.flushTimer) clearTimeout(this.flushTimer);
      for (const call of this.active.values()) call.controller.abort();
      this.socket?.close(1000, 'Runner shutdown');
      this.socket?.terminate();
      await Promise.all([...this.active.values()].map(call => call.done));
      await this.permissions.reset();
      this.permissions.close();
      await this.tools.close();
      this.lock.close();
    })();
    return this.closing;
  }
}

/** Failure notifications carry identity and status only, never process output or errors. */
export function processFailureEvent(job: JobView, eventId: string = randomUUID()): RuntimeEventMessage {
  if (job.state !== 'failed' || !job.finished || job.assist) throw new AppError('forbidden', 'Only completed non-Assist failures are runtime events');
  return runtimeEventSchema.parse({
    type: 'runtime_event', eventId, projectId: job.projectId, event: 'runner.process_failed',
    payload: {
      jobId: job.id, owner: job.owner, authorizationId: job.authorizationId, authorizationRevision: job.authorizationRevision,
      exitCode: job.exitCode, signal: job.signal,
      lines: [`Process failed${typeof job.exitCode === 'number' ? ` with exit code ${job.exitCode}` : ''}.`],
    },
  });
}
