import { effectiveProjectAccess } from '../shared/effective-permissions.js';
import { adapterFailureSchema, workDiagnosis } from '../shared/workspace-failure.js';
import { LOCAL_WORKSPACE_FAILOVER_CAPABILITY } from '../shared/protocol-v2.js';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { agentMessageSchema, AppError, MAX_FRAME, MACHINE_SCOPES, RUNNER_PROTOCOL, normalizePrincipal, principalSchema, projectGranted, result, terminalJob, type Principal, type ToolResult } from '../shared/protocol.js';
import { hash, Store, type Device, type ClientToken } from './store.js';
import { toolSchemas, toolScope, type ToolName } from '../shared/tools.js';
import { AssistSessions } from './assist.js';
import { assistFeature, ASSIST_MULTI_FEATURE } from '../shared/assist.js';
import { JobMirror, type JobRecord } from './jobs.js';
import { configuredProjects, projectCatalog } from './projects.js';
import { Calendar, type CalendarConfig } from './calendar.js';
import type { PermissionProject } from '../shared/permissions.js';
import type { ProbeCommand, ScopeBinding } from '../runtime/types.js';
import { LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY, LOCAL_WORKSPACE_DIRECT_CAPABILITY, LOCAL_WORKSPACE_METRICS_CAPABILITY, LOCAL_WORKSPACE_FAILURE_CAPABILITY, workspaceParallelCompatible, LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_MODEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY, runnerToServerV2Schema, runExecuteSchema, type HarnessKind, type RunExecute, type RunFinished, type RunBridgeRequest, type RunBridgeResponse, type RunnerToServerMsg } from '../shared/protocol-v2.js';

interface Connection {
  socket: WebSocket; ready: boolean; alive: boolean; inFlight: number; instanceId: string; reconciled: boolean;
  snapshot?: { id: string; nextPage: number; seen: Set<string> };
  permissionsReady: boolean; assistApproved?: boolean;
  capabilities?: string[];
  harnessHello?: Extract<RunnerToServerMsg, { type: 'runner.hello' }>;
}
interface Pending { deviceId: string; connection: Connection; family?: string; cancel: (error?: AppError) => void; resolve: (v: ToolResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface InvocationContext { family?: string; tokenHash?: string; expires?: number; actorId?: string }
interface LocalRun {
  connection: Connection; scope: ScopeBinding; frame: RunExecute;
  activity?: boolean; bridgeRequested?: boolean; baseAcknowledged?: boolean;
  resolve: (result: RunFinished) => void; reject: (error: Error) => void;
  onUpdate: (message: RunnerToServerMsg) => void; timer: NodeJS.Timeout; cleanup: () => void;
}
export class Hub {
  runtimeScopes: () => ScopeBinding[] = () => [];
  onRuntimeFailure?: (deviceId: string, projectId: string, jobId: string, eventId: string) => 'accepted' | 'ignored';
  onRuntimeDeviceChange?: (deviceId: string) => void;
  onHarnessBridge?: (deviceId: string, request: RunBridgeRequest) => Promise<Omit<RunBridgeResponse, 'type' | 'requestId'>>;
  private localRuns = new Map<string, LocalRun>();
  private bridgeRequests = new Set<string>();
  private connections = new Map<string, Connection>();
  private closed = false;
  private pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout;
  private permissionTimer: NodeJS.Timeout;
  readonly jobMirror: JobMirror;
  readonly assist: AssistSessions;
  readonly calendar: Calendar;
  private endAssist = (id: string) => {
    const session = this.assist.get(id);
    if (!session) return;
    for (const pending of [...this.pending.values()]) if (pending.deviceId === session.deviceId) pending.cancel(new AppError('assist_ended', 'Remote Assist ended', 403));
    const connection = this.connections.get(session.deviceId);
    if (connection?.ready && connection.socket.readyState === 1) {
      connection.permissionsReady = false;
      connection.socket.send(JSON.stringify({ type: 'assist_stop', sessionId: id, reason: session.reason ?? 'ended' }));
    }
  };
  private revoke = (family: string) => {
    for (const run of [...this.localRuns.values()]) if (`runtime:${run.scope.scopeKey}` === family) this.endLocalRun(run.frame.eventId, new AppError('credential_revoked', 'Runtime authority changed', 403));
    for (const session of this.store.all<import('../shared/assist.js').AssistSession>('assistSessions')) if (session.authorizationId === family && session.state !== 'ended') this.assist.end(session.sessionId, 'authorization_changed');
    for (const pending of [...this.pending.values()]) if (pending.family === family) pending.cancel(new AppError('credential_revoked', 'Credential revoked while the call was pending', 403));
    for (const connection of this.connections.values()) if (connection.ready && connection.socket.readyState === 1) {
      connection.socket.send(JSON.stringify({ type: 'authorization_changed', authorizationId: family }));
    }
  };
  constructor(private store: Store, calendarConfig?: CalendarConfig) {
    this.assist = new AssistSessions(store);
    store.on('assistEnded', this.endAssist);
    this.assist.sweep(true);
    this.jobMirror = new JobMirror(store);
    this.calendar = new Calendar(store, calendarConfig); this.calendar.start();
    store.on('revoked', this.revoke);
    store.on('permissionsChanged', this.revoke);
    this.permissionTimer = setInterval(() => { store.expireAuthorizations(); this.assist.sweep(); }, 1000).unref();
    this.timer = setInterval(() => {
      for (const [id, connection] of this.connections) {
        if (!connection.alive) { connection.socket.terminate(); continue; }
        connection.alive = false; connection.socket.ping();
        const device = this.store.get<Device>('devices', id);
        if (device) { device.lastSeen = Date.now(); this.store.put('devices', id, device); }
      }
    }, 15000).unref();
  }
  attach(device: Device, socket: WebSocket) {
    // Replacing a connection must reject the old connection's outstanding calls.
    this.connections.get(device.id)?.socket.close(4000, 'Replaced');
    const connection: Connection = { socket, ready: false, alive: true, inFlight: 0, instanceId: randomUUID(), reconciled: false, permissionsReady: true };
    this.connections.set(device.id, connection);
    const helloTimer = setTimeout(() => { if (!connection.ready) socket.close(4400, 'Hello required'); }, 10000).unref();
    socket.on('pong', () => { connection.alive = true; });
    socket.on('error', () => { socket.terminate(); });
    socket.on('message', data => {
      try {
        if (this.connections.get(device.id) !== connection) return;
        const raw = JSON.parse(data.toString());
        if (typeof raw.type === 'string' && /^(runner\.|run\.)/.test(raw.type)) {
          if (!connection.ready || !connection.permissionsReady || device.assistSessionId) throw new Error('Current ordinary Runner required');
          const message = runnerToServerV2Schema.parse(raw);
          if (message.type === 'runner.hello') {
            if (message.runnerId !== device.id) throw new Error('Runner identity mismatch');
            const current = this.store.get<Device>('devices', device.id)!;
            if (!current.capabilities?.includes(LOCAL_HARNESS_CAPABILITY)) throw new Error('Harness capability missing');
            const allowed = new Set(configuredProjects(current).map(project => project.id));
            if (Object.keys(message.workspaces).some(project => !allowed.has(project))) throw new Error('Unknown workspace');
            connection.harnessHello = message;
            this.store.put('runnerHarnesses', device.id, { ...message, updatedAt: Date.now() });
            return;
          }
          const run = this.localRuns.get(message.eventId);
          if (!run || run.connection !== connection) return;
          if (message.sessionId !== run.frame.sessionId) throw new Error('Session identity mismatch');
          if (message.type !== 'run.finished') run.activity = true;
          if (message.type === 'run.init_ack' && message.workBase) run.baseAcknowledged = true;
          if (message.type === 'run.bridge_request') {
            run.bridgeRequested = true;
            if (message.scopeKey !== run.scope.scopeKey || this.bridgeRequests.has(message.requestId) || this.bridgeRequests.size >= 256) throw new Error('Invalid bridge binding');
            this.bridgeRequests.add(message.requestId);
            void Promise.resolve().then(() => {
              if (!this.onHarnessBridge) throw new Error('Runtime bridge unavailable');
              return this.onHarnessBridge(device.id, message);
            }).catch(() => ({ ok: false, decision: 'deny' as const, message: 'Runtime rejected the bridge request' })).then(response => {
              if (this.localRuns.get(message.eventId) === run && connection.socket.readyState === 1) connection.socket.send(JSON.stringify({ ...response, type: 'run.bridge_response', requestId: message.requestId }));
            }).finally(() => this.bridgeRequests.delete(message.requestId));
          } else if (message.type === 'run.finished') {
            this.localRuns.delete(message.eventId); run.cleanup();
            // Never infer a clean failure from silence or from a provider
            // message. Even a signed-in Runner's hint must fit this event.
            if (message.workRetrySafety && (!run.frame.work?.allowFailover || run.bridgeRequested
              || !connection.capabilities?.includes(LOCAL_WORKSPACE_FAILOVER_CAPABILITY)
              || (message.workRetrySafety === 'not_started' ? run.activity
                : !run.frame.work.planOnly || !run.frame.readOnly || !run.baseAcknowledged))) delete message.workRetrySafety;
            // A provider failure carries no usable report. Keep its text out
            // of the session summary, durable inbox error and notifications.
            const provider = run.frame.work && adapterFailureSchema.safeParse(message.workFailure).data;
            if (provider) run.resolve({ type: message.type, eventId: message.eventId, sessionId: message.sessionId,
              outcome: message.outcome, finalText: '', error: workDiagnosis(provider).title, workFailure: provider, workMetrics: message.workMetrics,
              ...(message.workRetrySafety ? { workRetrySafety: message.workRetrySafety } : {}) });
            else run.resolve(message);
          } else run.onUpdate(message);
          return;
        }
        const message = agentMessageSchema.parse(raw);
        if (message.type === 'hello') {
          if (connection.ready) throw new Error('Duplicate hello');
          clearTimeout(helloTimer);
          const current = this.store.get<Device>('devices', device.id);
          if (!current || current.revoked || current.paused) { socket.close(4403, 'Access disabled'); return; }
          const assistSession = this.assist.forDevice(current);
          if (current.assistSessionId) {
            if (!assistSession || !message.assist || message.assist.feature !== assistFeature(assistSession.approval) || message.assist.sessionId !== assistSession.sessionId || assistSession.runnerInstanceId) throw new Error('Assist feature and fresh session required');
            this.assist.assertCurrent(assistSession, true);
            assistSession.runnerInstanceId = message.instanceId;
            this.store.put('assistSessions', assistSession.sessionId, assistSession);
          } else if (message.assist) throw new Error('Not an assistance device');
          current.platform = message.platform;
          current.projects = []; current.lastSeen = Date.now();
          current.runnerVersion = message.version;
          connection.instanceId = message.instanceId;
          connection.capabilities = message.capabilities;
          current.runnerInstanceId = connection.instanceId; current.capabilities = message.capabilities;
          current.runnerProtocol = RUNNER_PROTOCOL;
          connection.permissionsReady = false;
          current.permissionAppliedRevision = undefined; current.permissionError = undefined;
          this.store.put('devices', device.id, current);
          connection.ready = true;
          if (assistSession) {
            const feature = assistFeature(assistSession.approval);
            socket.send(JSON.stringify({ type: feature === ASSIST_MULTI_FEATURE ? 'assist_multi_welcome' : 'assist_welcome', protocol: RUNNER_PROTOCOL, feature, descriptor: this.assist.descriptor(assistSession), permissions: current.permissions }));
            return;
          }
          const families = [...new Set(this.store.all<ClientToken>('tokens').filter(token => !token.revoked && token.expires > Date.now()).map(token => token.family))].slice(0, 10000);
          const authorizations = [...families.map(id => ({ id, revision: this.store.get<{ revision: number }>('authorizations', id)?.revision ?? 0 })),
            ...this.runtimeGrants(device.id)];
          socket.send(JSON.stringify({ type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId: device.id, authorizations, runtimeFeatures: [LOCAL_WORKSPACE_CAPABILITY, LOCAL_WORKSPACE_PARALLEL_CAPABILITY, LOCAL_WORKSPACE_REVIEW_CAPABILITY, LOCAL_WORKSPACE_PLANNING_CAPABILITY, LOCAL_WORKSPACE_METRICS_CAPABILITY, LOCAL_WORKSPACE_FAILURE_CAPABILITY, LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_MODEL_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY], permissions: current.permissions ?? { revision: 0, projects: [], expiresAt: null, fallbackProjects: [] } }));
        } else if (message.type === 'assist_approved' || message.type === 'assist_ended') {
          const current = this.store.get<Device>('devices', device.id), session = current && this.assist.forDevice(current);
          if (!connection.ready || !session || session.sessionId !== message.sessionId || session.runnerInstanceId !== connection.instanceId || message.localConsentRevision !== session.localConsentRevision) throw new Error('Invalid local consent receipt');
          if (message.type === 'assist_ended') {
            this.assist.end(session.sessionId, message.reason);
            const ended = this.assist.get(session.sessionId)!; ended.cleanup = message.cleanup;
            this.store.put('assistSessions', ended.sessionId, ended);
          } else {
            this.assist.assertCurrent(session, true); connection.assistApproved = true;
            this.activateAssist(current!, connection);
          }
        } else if (message.type === 'permissions_applied') {
          if (!connection.ready) throw new Error('Hello required');
          const current = this.store.get<Device>('devices', device.id);
          if (!current || message.revision !== (current.permissions?.revision ?? 0)) return;
          connection.permissionsReady = !message.error;
          current.projects = message.projects; current.permissionAppliedRevision = message.error ? undefined : message.revision; current.permissionError = message.error;
          this.store.put('devices', device.id, current);
          if (current.assistSessionId) { if (message.error) this.assist.end(current.assistSessionId, 'permissions_failed'); else this.activateAssist(current, connection); }
          else this.syncRuntimeAuthorizations(device.id);
        } else if (message.type === 'watch_probe_result' || message.type === 'llm_result') {
          if (!connection.ready || device.assistSessionId) throw new Error('Background frame requires a current ordinary device');
          const pending = this.pending.get(message.id);
          if (!pending || pending.connection !== connection) return;
          // Permission updates retire requests before their cancelled Runner replies arrive.
          if (!connection.permissionsReady) throw new Error('Background frame requires current permissions');
          clearTimeout(pending.timer); this.pending.delete(message.id); connection.inFlight--;
          if (message.error) pending.reject(new AppError(message.error, 'Runner rejected background execution', 409));
          else pending.resolve(result(message.type === 'watch_probe_result' ? { hash: message.hash } : { text: message.text, claudeSessionId: message.claudeSessionId }));
        } else if (message.type === 'runtime_event') {
          if (!connection.ready || !connection.permissionsReady || device.assistSessionId) throw new Error('Background event requires an ordinary current Runner');
          const job = this.jobMirror.get(device.id, message.payload.jobId);
          if (!job || job.runnerInstanceId !== connection.instanceId || job.projectId !== message.projectId || job.owner !== message.payload.owner
            || job.assist || !job.finished || !['failed', 'timed_out', 'interrupted'].includes(job.state) && !(job.state === 'exited' && job.exitCode)
            || job.authorizationId !== message.payload.authorizationId || job.authorizationRevision !== message.payload.authorizationRevision) return;
          const acknowledge = (disposition: 'persisted' | 'ignored') => {
            if (this.store.get<Device>('devices', device.id)?.capabilities?.includes('runtime_event_ack')) socket.send(JSON.stringify({ type: 'runtime_event_ack', eventId: message.eventId, disposition }));
          };
          if (job.authorizationId && !job.authorizationId.startsWith('runtime:')) {
            const policy = this.store.get<{ revision: number }>('authorizations', job.authorizationId);
            const valid = this.store.all<ClientToken>('tokens').some(token => token.family === job.authorizationId && token.id === job.owner && !token.revoked && token.expires > Date.now());
            if (!valid || (policy?.revision ?? 0) !== (job.authorizationRevision ?? 0)) { acknowledge('ignored'); return; }
          }
          try { acknowledge(this.onRuntimeFailure?.(device.id, message.projectId, job.id, message.eventId) === 'accepted' ? 'persisted' : 'ignored'); }
          catch { /* No ACK until durable admission succeeds; the Runner retries its persisted event. */ }
        } else if (message.type === 'result') {
          if (!connection.ready) throw new Error('Hello required');
          if (this.connections.get(device.id) !== connection) return;
          const pending = this.pending.get(message.id);
          if (!pending || pending.connection !== connection) return;
          clearTimeout(pending.timer); this.pending.delete(message.id);
          connection.inFlight--; pending.resolve(message.result);
        } else {
          if (!connection.ready || this.connections.get(device.id) !== connection) throw new Error('Current registered connection required');
          if (message.type === 'job_update') this.jobMirror.accept(device.id, connection.instanceId, message.job);
          else {
            if (message.page === 0) connection.snapshot = { id: message.snapshotId, nextPage: 0, seen: new Set() };
            const snapshot = connection.snapshot;
            if (!snapshot || snapshot.id !== message.snapshotId || snapshot.nextPage !== message.page) throw new Error('Invalid job snapshot sequence');
            this.store.transaction(() => {
              for (const job of message.jobs) {
                if (snapshot.seen.has(job.id) || snapshot.seen.size >= 10000) throw new Error('Duplicate or oversized job snapshot');
                snapshot.seen.add(job.id); this.jobMirror.accept(device.id, connection.instanceId, job);
              }
            });
            snapshot.nextPage++;
            if (message.done) { this.jobMirror.reconcile(device.id, snapshot.seen); connection.snapshot = undefined; connection.reconciled = true; }
          }
        }
      } catch { socket.close(4400, 'Invalid protocol frame'); }
    });
    socket.on('close', () => {
      for (const run of [...this.localRuns.values()]) if (run.connection === connection) this.endLocalRun(run.frame.eventId, new AppError('device_disconnected', 'Runner disconnected; inspect the saved worktree before retrying', 503));
      if (!this.closed && this.connections.get(device.id) === connection) this.onRuntimeDeviceChange?.(device.id);
      if (!this.closed && device.assistSessionId) {
        this.assist.end(device.assistSessionId, 'disconnected');
        const session = this.assist.get(device.assistSessionId);
        if (session?.cleanup === 'pending') { session.cleanup = 'unconfirmed'; this.store.put('assistSessions', session.sessionId, session); }
      }
      clearTimeout(helloTimer);
      if (this.connections.get(device.id) === connection) this.connections.delete(device.id);
      for (const [id, pending] of this.pending) {
        if (pending.connection === connection) {
          clearTimeout(pending.timer); this.pending.delete(id);
          pending.reject(new AppError('device_disconnected', 'Device disconnected; operation outcome may be unknown. Inspect before retrying.', 503));
        }
      }
    });
  }
  private activateAssist(device: Device, connection: Connection) {
    const session = this.assist.forDevice(device);
    if (!session || !connection.assistApproved || !connection.permissionsReady || session.state === 'active') return;
    this.assist.assertCurrent(session, true);
    session.state = 'active'; this.store.put('assistSessions', session.sessionId, session);
    connection.socket.send(JSON.stringify({ type: 'assist_active', sessionId: session.sessionId, localConsentRevision: session.localConsentRevision }));
  }
  devices(principal?: Principal) {
    if (principal?.bindingMode === 'none') return [];
    return this.store.all<Device>('devices').filter(device => !device.revoked && (!principal || (device.assistSessionId ? !!this.assist.principal(device, principal) : !principal.devices || principal.devices.includes(device.id)))).map(({ tokenHash, ...device }) => {
      const effective = principal && device.assistSessionId ? this.assist.principal(device as Device, principal)! : principal;
      return ({
      ...device,
      ...(principal ? { permissions: undefined, permanentProjects: undefined, knownProjectIds: undefined } : { projectCatalog: projectCatalog(device as Device) }),
      projects: (device.projects as { id: string; commandMode?: 'allowlist' | 'unrestricted'; filesystemScope?: 'project' | 'device'; readOnly?: boolean }[])
        .filter(project => !effective || projectGranted(effective, device.id, project.id))
        .map(project => {
          if (!effective) return project;
          const access = device.assistSessionId ? this.assist.principal(device as Device, principal!, project.id)! : effective;
          return { ...project, ...effectiveProjectAccess(project, access), ...(device.assistSessionId ? { scopes: access.scopes } : {}) };
        }),
      online: !!this.connections.get(device.id)?.ready,
    }); });
  }
  private observedJob(job: JobRecord) {
      const connection = this.connections.get(job.deviceId);
      const device = this.store.get<Device>('devices', job.deviceId);
      const available = !!(device && !device.revoked && !device.paused && connection?.ready && connection.reconciled && connection.instanceId === job.runnerInstanceId && !job.missingSince);
      return { ...job, available, observation: available ? 'live' : terminalJob(job) ? 'retained' : job.missingSince ? 'missing' : 'unconfirmed' };
  }
  jobs(principal?: Principal, options?: { deviceId?: string; projectId?: string; limit?: number }) {
    return this.jobMirror.list(principal, options).map(job => this.observedJob(job));
  }
  async manageJob(deviceId: string, id: string, action: 'output' | 'tail' | 'stop', cursor?: number, length = 65536) {
    const record = this.jobMirror.get(deviceId, id), job = record && this.observedJob(record);
    if (!job || !job.available) throw new AppError('job_unavailable', 'Job is unavailable on its exact registered Runner instance', 503);
    if (job.assist) throw new AppError('assist_forbidden', 'Use the bound MCP client or end the assistance session; administrator job impersonation is disabled', 403);
    const principal: Principal = { id: job.owner, scopes: [action === 'stop' ? 'execute' : 'read'], devices: [deviceId], projects: [job.projectId] };
    return this.invoke(principal, action === 'output' ? 'read_process_output' : action === 'tail' ? 'tail_process_output' : 'stop_process', { deviceId, projectId: job.projectId, processId: id, ...(action !== 'stop' ? { ...(cursor === undefined ? {} : { cursor }), length } : {}) }, undefined, { actorId: 'admin' });
  }
  disconnect(id: string, revoked = false) { this.connections.get(id)?.socket.close(revoked ? 4401 : 4403, 'Device access disabled'); }
  sendPermissions(id: string) {
    for (const run of [...this.localRuns.values()]) if (run.scope.deviceId === id) this.endLocalRun(run.frame.eventId, new AppError('permissions_changed', 'Device permissions changed', 403));
    this.onRuntimeDeviceChange?.(id);
    const device = this.store.get<Device>('devices', id), connection = this.connections.get(id);
    if (!device?.permissions || !connection?.ready) return;
    connection.permissionsReady = false;
    for (const pending of [...this.pending.values()]) if (pending.deviceId === id) pending.cancel(new AppError('permissions_changed', 'Device permissions changed while a call was pending', 403));
    connection.socket.send(JSON.stringify({ type: 'permissions', permissions: device.permissions }));
  }
  private runtimeGrants(deviceId: string) {
    return this.runtimeScopes().filter(scope => scope.enabled && scope.deviceId === deviceId).map(scope => ({ id: `runtime:${scope.scopeKey}`, revision: scope.updatedAt }));
  }
  syncRuntimeAuthorizations(deviceId: string) {
    const device = this.store.get<Device>('devices', deviceId), connection = this.connections.get(deviceId);
    if (!device || device.assistSessionId || !connection?.ready || !device.capabilities?.includes('runtime_authorizations')) return;
    connection.socket.send(JSON.stringify({ type: 'runtime_authorizations', authorizations: this.runtimeGrants(deviceId) }));
  }
  cancelRuntimeScope(scopeKey: string) { this.revoke(`runtime:${scopeKey}`); }
  private endLocalRun(eventId: string, error: Error) {
    const run = this.localRuns.get(eventId);
    if (!run) return;
    this.localRuns.delete(eventId); run.cleanup();
    if (run.connection.socket.readyState === 1) run.connection.socket.send(JSON.stringify({ type: 'run.cancel', eventId, reason: error.message.slice(0, 2048) }));
    run.reject(error);
  }
  incrementalPlanningAvailable(deviceId: string) {
    return this.connections.get(deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_INCREMENTAL_CAPABILITY) === true;
  }
  directDeliveryAvailable(deviceId: string) {
    return this.connections.get(deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_DIRECT_CAPABILITY) === true;
  }
  localHarnessInfo(deviceId: string, currentOnly = false) {
    const connection = this.connections.get(deviceId);
    if (currentOnly && (!connection?.ready || !connection.permissionsReady || connection.socket.readyState !== 1)) return;
    const hello = connection?.harnessHello ?? (currentOnly ? undefined : this.store.get<Extract<RunnerToServerMsg, { type: 'runner.hello' }>>('runnerHarnesses', deviceId));
    return hello ? { harnesses: hello.harnesses.map(info => info.kind), models: hello.models ?? [] } : undefined;
  }
  supportsWorkspaceFailover(deviceId: string) {
    return this.connections.get(deviceId)?.capabilities?.includes(LOCAL_WORKSPACE_FAILOVER_CAPABILITY) === true;
  }
  nativeFullUnavailable(scope: ScopeBinding, harness?: HarnessKind): string | undefined {
    const binding = this.runtimeScopes().find(item => item.scopeKey === scope.scopeKey);
    const device = this.store.get<Device>('devices', scope.deviceId), connection = this.connections.get(scope.deviceId);
    if (!binding?.enabled || JSON.stringify(binding) !== JSON.stringify(scope)) return 'Scope binding changed or is disabled';
    if (!device || device.revoked || device.paused || device.assistSessionId || !connection?.ready || connection.socket.readyState !== 1) return 'Ordinary Runner is unavailable';
    if (!connection.permissionsReady || device.permissionError || device.permissionAppliedRevision !== device.permissions?.revision) return 'Runner permissions are not current';
    const capabilities = connection.capabilities ?? [];
    if (![LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, LOCAL_HARNESS_NATIVE_FULL_CAPABILITY].every(capability => capabilities.includes(capability))) return 'Runner native access is not locally enabled or supported';
    // Only this connection may attest installed engines and its local native opt-in.
    if (!connection.harnessHello || connection.harnessHello.runnerId !== device.id) return 'Runner engine catalog is not current';
    if (!Object.hasOwn(connection.harnessHello.workspaces, scope.projectId)) return 'Bound project is unavailable on this Runner';
    if (harness && !connection.harnessHello.harnesses.some(info => info.kind === harness)) return 'Selected engine is unavailable on this Runner';
    if (scope.worktreeOnly || !scope.allowWrites || !scope.allowExecution || !scope.allowGit) return 'Scope requires write, execution and Git grants without a worktree restriction';
    const permissions = device.permissions;
    const projects = permissions ? permissions.expiresAt && permissions.expiresAt <= Date.now() ? permissions.fallbackProjects : permissions.projects : [];
    const project = projects.find(item => item.id === scope.projectId);
    const applied = device.projects.find(item => (item as { id?: string }).id === scope.projectId) as Partial<PermissionProject> | undefined;
    if (!project || !applied || scope.rootHash !== hash(project.root) || scope.permissionRevision !== permissions?.revision) return 'Bound project or permissions changed';
    if ([project, applied].some(policy => policy.readOnly || policy.filesystemScope !== 'device' || policy.commandMode !== 'unrestricted' || !policy.allowGitWrite || !policy.allowGitNetwork || !policy.allowGitPush)) return 'Project requires device filesystem, unrestricted execution and all Git grants';
    return undefined;
  }
  executeLocal(scope: ScopeBinding, input: RunExecute, onUpdate: (message: RunnerToServerMsg) => void, signal?: AbortSignal): Promise<RunFinished> {
    const frame = runExecuteSchema.parse(input), connection = this.connections.get(scope.deviceId), device = this.store.get<Device>('devices', scope.deviceId);
    const binding = this.runtimeScopes().find(item => item.scopeKey === scope.scopeKey);
    if (frame.access === 'native_full') {
      const reason = this.nativeFullUnavailable(scope, frame.harness);
      if (reason || frame.readOnly || frame.maintenance || frame.oneShotApprovedDigest || frame.principal.runtimeWorktreeOnly || !frame.principal.unrestrictedExecution || !['write', 'execute', 'git'].every(grant => frame.principal.scopes.includes(grant as 'write' | 'execute' | 'git'))) {
        throw new AppError('native_full_unavailable', reason ?? 'Native access cannot be combined with restricted or resumed approval turns', 409);
      }
    }
    if (!binding?.enabled || JSON.stringify(binding) !== JSON.stringify(scope)) throw new AppError('scope_changed', 'Runtime binding changed', 409);
    if (!connection?.ready || !connection.permissionsReady || !device || device.revoked || device.paused || device.assistSessionId) throw new AppError('device_unavailable', 'Runner is unavailable', 503);
    if (!device.capabilities?.includes(LOCAL_HARNESS_CAPABILITY)) throw new AppError('capability_unavailable', 'Runner requires local CLI support', 409);
    if (frame.work && (!device.capabilities.includes(LOCAL_WORKSPACE_CAPABILITY) || !device.capabilities.includes(LOCAL_WORKSPACE_PARALLEL_CAPABILITY))) throw new AppError('workspace_capability_unavailable', 'Upgrade this Runner for isolated workspace composition and verified delivery receipts', 409);
    if (frame.work?.reviewOnly && !connection.capabilities?.includes(LOCAL_WORKSPACE_REVIEW_CAPABILITY)) throw new AppError('review_unavailable', 'Upgrade this Runner for read-only peer reviews', 409);
    if ((frame.work?.planOnly || frame.work?.writePaths) && !connection.capabilities?.includes(LOCAL_WORKSPACE_PLANNING_CAPABILITY)) throw new AppError('planning_unavailable', 'Upgrade this Runner for read-only planning and scoped module outputs', 409);
    if (frame.work?.incrementalCandidates && !this.incrementalPlanningAvailable(scope.deviceId)) throw new AppError('planning_unavailable', 'Runner no longer supports incremental planning', 409);
    if (frame.work?.directDelivery && !this.directDeliveryAvailable(scope.deviceId)) throw new AppError('direct_delivery_unavailable', 'Upgrade this Runner to verify direct file delivery', 409);
    if (frame.scopeKey !== scope.scopeKey || frame.projectSlug !== scope.projectId || frame.principal.authorizationId !== `runtime:${scope.scopeKey}` || frame.principal.authorizationRevision !== scope.updatedAt || !projectGranted(frame.principal, scope.deviceId, scope.projectId)) throw new AppError('scope_forbidden', 'Run does not match its bound scope', 403);
    const sameScope = [...this.localRuns.values()].filter(run => run.scope.scopeKey === scope.scopeKey);
    if (this.localRuns.has(frame.eventId) || this.localRuns.size >= 64 || sameScope.some(run => !workspaceParallelCompatible(frame, run.frame)) || sameScope.length >= (frame.work?.parallel ? frame.work.maxConcurrentTasks : 1)) throw new AppError('scope_busy', 'Scope has an incompatible run or reached its saved workspace concurrency limit', 409);
    const turnSettings = connection.capabilities?.includes(LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY);
    if (!turnSettings && (input.model !== undefined || input.thinking !== undefined)) throw new AppError('turn_settings_unavailable', 'Runner must be upgraded to select model or thinking settings', 409);
    // Strict legacy peers do not know these optional fields. Preserve the old
    // project-root/approval semantics through the established cwd/readOnly fields.
    const wireFrame: RunExecute = { ...frame };
    if (frame.work?.allowFailover && !connection.capabilities?.includes(LOCAL_WORKSPACE_FAILOVER_CAPABILITY)) {
      wireFrame.work = { ...frame.work }; delete wireFrame.work.allowFailover;
    }
    if (!turnSettings) {
      delete wireFrame.access; delete wireFrame.model; delete wireFrame.thinking;
      if (frame.harness === 'pi') wireFrame.readOnly = true;
    }
    if (Buffer.byteLength(JSON.stringify(wireFrame)) > MAX_FRAME) throw new AppError('work_context_limit', 'Immutable workspace inputs exceed the bounded transport budget', 409);
    if (signal?.aborted) throw new AppError('cancelled', 'Run cancelled', 408);
    return new Promise((resolve, reject) => {
      const abort = () => this.endLocalRun(frame.eventId, new AppError('cancelled', 'Runtime run cancelled', 408));
      const timer = setTimeout(() => this.endLocalRun(frame.eventId, new AppError('run_timeout', 'CLI exceeded the run time limit', 408)), frame.timeoutMs + 5000).unref();
      this.localRuns.set(frame.eventId, { scope, frame, connection, resolve, reject, onUpdate, timer, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } });
      signal?.addEventListener('abort', abort, { once: true });
      connection.socket.send(JSON.stringify(wireFrame), error => { if (error) this.endLocalRun(frame.eventId, new AppError('device_disconnected', 'CLI run dispatch failed', 503)); });
    });
  }
  private backgroundPrincipal(scope: ScopeBinding): Principal {
    return { id: `runtime:${scope.scopeKey}`, authorizationId: `runtime:${scope.scopeKey}`, authorizationRevision: scope.updatedAt,
      scopes: ['read', ...(scope.allowExecution ? ['execute' as const] : [])], devices: [scope.deviceId], projects: [scope.projectId],
      projectGrants: { [scope.deviceId]: [scope.projectId] }, bindingMode: 'bound_projects', machineAccess: false, unrestrictedExecution: scope.allowExecution };
  }
  private async background(scope: ScopeBinding, frame: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 15000) {
    const binding = this.runtimeScopes().find(item => item.scopeKey === scope.scopeKey);
    if (!binding || !binding.enabled || JSON.stringify(binding) !== JSON.stringify(scope)) throw new AppError('scope_changed', 'Background scope is no longer current', 409);
    const device = this.store.get<Device>('devices', scope.deviceId), connection = this.connections.get(scope.deviceId);
    const tool = String(frame.type);
    if (!scope.allowExecution || !device || device.revoked || device.paused || device.assistSessionId || !connection?.ready || !connection.permissionsReady) throw new AppError('device_unavailable', 'Runner is not ready for background execution', 503);
    if (!device.capabilities?.includes(tool)) throw new AppError('capability_unavailable', 'Runner must be upgraded and configured for this capability', 409);
    if (connection.inFlight >= 32 || this.pending.size >= 256) throw new AppError('busy', 'Too many concurrent calls', 429);
    return this.dispatch(connection, scope.deviceId, this.backgroundPrincipal(scope), tool, {}, signal,
      { family: `runtime:${scope.scopeKey}` }, frame, timeoutMs);
  }
  async watchProbe(scope: ScopeBinding, command: ProbeCommand, signal?: AbortSignal): Promise<string> {
    const output = await this.background(scope, { type: 'watch_probe', projectId: scope.projectId, ...command }, signal);
    const receipt = output.structuredContent as { hash?: string } | undefined;
    if (!receipt?.hash || !/^[a-f0-9]{64}$/.test(receipt.hash)) throw new AppError('invalid_probe', 'Runner returned an invalid probe receipt', 502);
    return receipt.hash;
  }
  async generateLocal(scope: ScopeBinding, prompt: string, signal?: AbortSignal, executable?: string): Promise<string> {
    const output = await this.background(scope, { type: 'llm_generate', projectId: scope.projectId, prompt, ...(executable ? { executable } : {}) }, signal, 300000);
    const receipt = output.structuredContent as { text?: string } | undefined;
    if (typeof receipt?.text !== 'string') throw new AppError('invalid_cli_result', 'Runner returned an invalid CLI result', 502);
    return receipt.text;
  }
  async invoke(principal: Principal, tool: string, input: Record<string, unknown>, signal?: AbortSignal, context?: InvocationContext): Promise<ToolResult> {
    const started = Date.now();
    let deviceId = typeof input.deviceId === 'string' ? input.deviceId : '';
    const projectId = typeof input.projectId === 'string' ? input.projectId : '';
    let status = 'error';
    try {
      if (context?.tokenHash) {
        const credential = this.store.tokenByHash(context.tokenHash);
        if (!credential || credential.revoked || credential.expires <= Date.now() || credential.id !== principal.id || credential.family !== context.family) throw new AppError('credential_revoked', 'Credential is no longer valid at dispatch', 403);
        principal = principalSchema.parse(credential);
        context = { ...context, expires: Math.min(credential.expires, credential.authorizationExpiresAt ?? Infinity) };
        principal.credentialExpiresAt = credential.expires;
      }
      principal = normalizePrincipal(principal);
      if (principal.bindingMode === 'none') throw new AppError('ERR_NO_WORKSPACE_BINDING', 'Client has no workspace binding', 403);
      if (principal.workIds !== undefined) throw new AppError('work_only_credential', 'This credential can access only its named durable works', 403);
      if (!Object.hasOwn(toolSchemas, tool)) throw new AppError('unknown_tool', 'Unknown tool');
      const name = tool as ToolName;
      const args = toolSchemas[name].parse(input);
      if (!deviceId) {
        const devices = this.devices(principal).filter(device => device.online && !device.paused);
        if (devices.length !== 1) throw new AppError('device_required', 'Specify deviceId; no unambiguous online device');
        if (devices[0]!.assistSessionId) throw new AppError('device_required', 'Specify the assistance deviceId from list_devices');
        deviceId = devices[0]!.id;
      }
      const selectedDevice = this.store.get<Device>('devices', deviceId);
      if (selectedDevice?.assistSessionId) {
        if (!context?.tokenHash || context.family !== principal.authorizationId) throw new AppError('assist_forbidden', 'A bound client credential is required', 403);
        const effective = this.assist.principal(selectedDevice, principal, projectId);
        if (!effective) throw new AppError('assist_forbidden', 'Client is not authorized for this assistance session or project', 403);
        principal = effective;
      }
      if (principal.tools && !principal.tools.includes(name)) throw new AppError('tool_forbidden', 'Tool is disabled for this client authorization', 403);
      if (!principal.scopes.includes(toolScope(name))) throw new AppError('forbidden', 'Token lacks the required tool scope', 403);
      if (principal.projects && !principal.projects.includes(projectId)) throw new AppError('forbidden', 'Project is outside token grants', 403);
      const devices = this.devices(principal).filter(device => device.online && !device.paused);
      if (principal.devices && !principal.devices.includes(deviceId)) throw new AppError('forbidden', 'Device is outside token grants', 403);
      if (!projectGranted(principal, deviceId, projectId)) throw new AppError('forbidden', 'Device/project pair is outside token grants', 403);
      const device = devices.find(item => item.id === deviceId);
      if (!device) throw new AppError('device_unavailable', 'Device is offline, paused or revoked', 503);
      if (!device.projects.some(project => project.id === projectId)) throw new AppError('unknown_project', 'Project is not registered');
      const connection = this.connections.get(deviceId)!;
      if (!connection.permissionsReady) throw new AppError('permissions_updating', 'Runner has not acknowledged the current device permissions', 503);
      if (connection.inFlight >= 32 || this.pending.size >= 256) throw new AppError('busy', 'Too many concurrent calls', 429);
      const registered = this.store.get<Device>('devices', deviceId)!;
      if (registered.capabilities && !registered.capabilities.includes(name)) throw new AppError('capability_unavailable', 'Runner does not advertise this tool');
      if (signal?.aborted) throw new AppError('cancelled', 'Call cancelled', 408);
      const output = await this.dispatch(connection, deviceId, principal, name, args, signal, context);
      status = output.isError ? 'tool_error' : 'ok'; return output;
    } finally {
      this.store.audit({ principal: context?.actorId ?? principal.id, deviceId, projectId, tool, argsHash: hash(JSON.stringify(input)), status, durationMs: Date.now() - started });
    }
  }
  private dispatch(connection: Connection, deviceId: string, principal: Principal, tool: string, args: Record<string, unknown>, signal?: AbortSignal, context?: InvocationContext, frame?: Record<string, unknown>, timeoutMs = 45000): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const cancel = (error?: AppError) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id); connection.inFlight--; clearTimeout(pending.timer);
        if (connection.socket.readyState === 1) connection.socket.send(JSON.stringify({ type: 'cancel', id }));
        signal?.removeEventListener('abort', abort);
        reject(error instanceof AppError ? error : new AppError('cancelled', 'Call cancelled or timed out; inspect state before retrying', 408));
      };
      const abort = () => cancel();
      if (signal?.aborted) { reject(new AppError('cancelled', 'Call cancelled', 408)); return; }
      const finish = <T>(callback: (value: T) => void) => (value: T) => { signal?.removeEventListener('abort', abort); callback(value); };
      const deadline = Math.min(timeoutMs, context?.expires ? context.expires - Date.now() : timeoutMs);
      if (deadline <= 0) { reject(new AppError('credential_expired', 'Credential expired before dispatch', 401)); return; }
      const timer = setTimeout(cancel, deadline).unref();
      this.pending.set(id, { deviceId, connection, family: context?.family, cancel, timer, resolve: finish(resolve), reject: finish(reject) });
      connection.inFlight++;
      signal?.addEventListener('abort', abort, { once: true });
      // Protocol-v2 Runners released before v0.5.0 only recognize machine scopes.
      // Task/calendar authority is enforced here and must never enter a Runner call.
      const runnerPrincipal = principalSchema.parse({ ...principal, scopes: principal.scopes.filter(scope => MACHINE_SCOPES.some(machine => machine === scope)) });
      connection.socket.send(JSON.stringify(frame ? { ...frame, id, principal: runnerPrincipal } : { type: 'call', id, tool, args, principal: runnerPrincipal }), error => { if (error) cancel(); });
    });
  }
  close() {
    this.closed = true;
    for (const run of [...this.localRuns.values()]) this.endLocalRun(run.frame.eventId, new Error('Server shutdown'));
    clearInterval(this.timer);
    clearInterval(this.permissionTimer);
    this.store.off('assistEnded', this.endAssist);
    this.store.off('revoked', this.revoke);
    this.store.off('permissionsChanged', this.revoke);
    for (const connection of this.connections.values()) connection.socket.close(1001, 'Server shutdown');
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('Server shutdown')); }
    this.pending.clear();
    return this.calendar.close();
  }
}
