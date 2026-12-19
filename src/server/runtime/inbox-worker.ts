import type { EventOrder, RuntimeStore } from '../../runtime/store.js';
import type { FailoverOffer } from '../../runtime/workspace-failover.js';
import type { RuntimeEvent, RuntimeSession, ScopeBinding } from '../../runtime/types.js';
import type { RunFinished } from '../../shared/protocol-v2.js';
import { AppError } from '../../shared/protocol.js';
import { workFailureFromError, type WorkFailure } from '../../shared/workspace-failure.js';

export type LocalReceipt = RunFinished & { failoverOffer?: FailoverOffer };
interface Options {
  store: RuntimeStore;
  canDrain: (scopeKey: string) => boolean;
  execute: (scope: ScopeBinding, event: RuntimeEvent, session: RuntimeSession, signal: AbortSignal) => Promise<LocalReceipt>;
  maxRunsPerHour: number; timeoutMs: number;
  order?: EventOrder;
  maxConcurrentRuns?: number; maxConcurrentRunsPerDevice?: number;
  admit?: (event: RuntimeEvent, active: RuntimeEvent[], freeSlots: number) => string | null | false;
  onFinished?: (event: RuntimeEvent, receipt: LocalReceipt, session: RuntimeSession) => void | 'failover';
  onFailed?: (event: RuntimeEvent, message: string, failure?: WorkFailure) => void;
}
interface Active { controller: AbortController; promise: Promise<void> }
interface Job { promise: Promise<void>; requested: boolean; active: Map<string, Active>; notify?: () => void }

async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Execution interrupted; effects are uncertain'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), stopped]); }
  finally { if (abort) signal.removeEventListener('abort', abort); }
}

/** A scope pump admits only trusted compatible work groups; legacy events remain exclusive. */
export class InboxWorker {
  private jobs = new Map<string, Job>();
  private paused = new Set<string>();
  private cancelling = new Set<string>();
  private waiting = new Map<string, string>();
  private deviceUsage = new Map<string, number>();
  private used = 0;
  private closed = false;
  constructor(private options: Options) {}
  capacity(deviceId: string) {
    const deviceUsed = this.deviceUsage.get(deviceId) ?? 0;
    const deviceLimit = this.options.maxConcurrentRunsPerDevice ?? 4, limit = this.options.maxConcurrentRuns ?? 16;
    const reason = this.used >= limit ? 'server' : deviceUsed >= deviceLimit ? 'device' : undefined;
    return { reason, deviceUsed, deviceLimit, used: this.used, limit };
  }
  // One released slot wakes one compatible project, in insertion order.
  // A busy device must not hold up another device with available slots.
  private wakeWaiting() {
    if (this.closed) return;
    for (const [key, device] of this.waiting) {
      if (this.capacity(device).reason) continue;
      this.waiting.delete(key);
      if (this.paused.has(key) || !this.options.canDrain(key)) continue;
      void this.wake(key).catch(() => {});
      return;
    }
  }
  activeScopeKeys() { return [...this.jobs.keys()]; }
  wake(key: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.cancelling.has(key)) return this.jobs.get(key)?.promise ?? Promise.resolve();
    this.paused.delete(key);
    const waitingDevice = this.waiting.get(key);
    if (waitingDevice && this.capacity(waitingDevice).reason) return this.jobs.get(key)?.promise ?? Promise.resolve();
    this.waiting.delete(key);
    const active = this.jobs.get(key);
    if (active) { active.requested = true; active.notify?.(); return active.promise; }
    const job: Job = { promise: Promise.resolve(), requested: true, active: new Map() };
    this.jobs.set(key, job);
    job.promise = Promise.resolve().then(() => this.drain(key, job));
    return job.promise;
  }
  async cancelScope(key: string) {
    this.paused.add(key); this.cancelling.add(key);
    this.waiting.delete(key);
    const job = this.jobs.get(key);
    for (const active of job?.active.values() ?? []) active.controller.abort(new Error('Scope authority changed; interrupted effects are uncertain'));
    job?.notify?.();
    try { if (job) await Promise.allSettled([job.promise]); }
    finally { this.cancelling.delete(key); }
  }
  async close() {
    this.closed = true; this.waiting.clear();
    for (const job of this.jobs.values()) {
      for (const active of job.active.values()) active.controller.abort(new Error('Server shutdown'));
      job.notify?.();
    }
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise));
  }
  private async drain(key: string, job: Job) {
    const store = this.options.store;
    try {
      while (true) {
        job.requested = false;
        while (!this.closed && !this.paused.has(key) && this.options.canDrain(key)) {
          const scope = store.getScope(key);
          if (!scope?.enabled) break;
          if (store.runsStarted(key) >= this.options.maxRunsPerHour) {
            if (store.hasClaimableEvent(key)) store.enqueueOutbox({ scopeKey: key, sessionId: null, channel: 'dashboard', kind: 'alert', dedupeKey: `run-limit:${key}:${Math.floor(Date.now() / 3600000)}`, payload: { text: 'This project reached its hourly run limit. Pending events will resume in the next hour.' } });
            break;
          }
          const { deviceId } = scope, capacity = this.capacity(deviceId);
          if (capacity.reason) {
            if (store.hasClaimableEvent(key)) this.waiting.set(key, deviceId);
            break;
          }
          // Synchronous through admission and accounting: a waiting event
          // never reserves a run, and two pumps cannot take the same slot.
          const freeSlots = Math.min(capacity.deviceLimit - capacity.deviceUsed, capacity.limit - capacity.used);
          const admit = this.options.admit;
          const event = store.claimNextPendingEvent(key, Date.now(), true,
            admit && ((candidate, active) => admit(candidate, active, freeSlots)), this.options.order);
          if (!event) break;
          this.waiting.delete(key);
          this.used++; this.deviceUsage.set(deviceId, capacity.deviceUsed + 1);
          const controller = new AbortController();
          const active: Active = { controller, promise: Promise.resolve() };
          job.active.set(event.id, active);
          active.promise = this.executeEvent(key, event, controller).finally(() => {
            job.active.delete(event.id); this.used--;
            const left = this.deviceUsage.get(deviceId)! - 1;
            if (left) this.deviceUsage.set(deviceId, left); else this.deviceUsage.delete(deviceId);
            // Rejoin behind other waiting scopes instead of taking the
            // next slot back immediately when a busy project has a backlog.
            this.waiting.delete(key);
            this.wakeWaiting();
            job.requested = true; job.notify?.();
          });
        }
        if (!job.active.size) { if (job.requested && !this.closed && !this.paused.has(key)) continue; break; }
        // Both completion and a new durable event/base acknowledgement can wake this pump.
        await new Promise<void>(resolve => { job.notify = resolve; });
        job.notify = undefined;
      }
    } finally {
      if (job.active.size) await Promise.allSettled([...job.active.values()].map(active => active.promise));
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      this.wakeWaiting();
    }
  }
  private async executeEvent(key: string, event: RuntimeEvent, controller: AbortController) {
    const store = this.options.store;
    const timer = setTimeout(() => controller.abort(new AppError('run_timeout', 'CLI run time limit exceeded', 408)), this.options.timeoutMs).unref();
    let session: RuntimeSession | undefined, settled = false;
    try {
      const scope = store.getScope(key)!;
      const fresh = ['schedule', 'dreaming'].includes(String(event.payload.kind)) || event.source === 'webhook';
      session = !fresh && event.sessionId ? store.getSession(event.sessionId) : undefined;
      if (event.sessionId && !fresh && (!session || session.scopeKey !== key)) throw new Error('Event session does not belong to this scope');
      if (session?.status === 'waiting_approval' && event.source !== 'approval') throw new Error('Resolve this session approval before replying');
      session ??= store.createSession(key);
      store.bindEventSession(event.id, session.id);
      if (event.payload.kind === 'follow_up') session.followupDepth = Math.max(session.followupDepth, Number(event.payload.followupDepth) || 0);
      else if (!['approval', 'peer_handoff'].includes(event.source)) session.followupDepth = 0;
      session.status = 'running'; session.updatedAt = Date.now(); store.saveSession(session);
      // A supplied admission callback reserves hourly/work quotas in the same transaction as the claim.
      if (!this.options.admit && !store.reserveRun(key, this.options.maxRunsPerHour)) { store.markEvent(event.id, 'pending'); return; }
      const receipt = await abortable(controller.signal, () => this.options.execute(scope, event, session!, controller.signal));
      controller.signal.throwIfAborted();
      const current = store.getSession(session.id)!;
      current.status = receipt.outcome === 'deferred' ? 'waiting_approval' : 'idle';
      current.vendorSessionId = receipt.vendorSessionId || current.vendorSessionId;
      current.lastSummary = receipt.finalText.slice(0, 16384); current.lastDiffStat = receipt.diffStat?.slice(0, 16384);
      current.turnCount = (current.turnCount ?? 0) + 1; current.updatedAt = Date.now(); store.saveSession(current);
      const failed = receipt.outcome === 'failed' || receipt.outcome === 'cancelled';
      const action = store.transaction(() => {
        store.markEvent(event.id, failed ? 'failed' : 'done', receipt.error);
        return this.options.onFinished?.(event, receipt, current);
      });
      settled = true;
      // A trusted composition conflict has already queued its bounded repair in onFinished.
      // Its provenance stays in work history; ordinary automatic recovery needs no alert card.
      if (failed && !receipt.workConflict && action !== 'failover') throw new Error(receipt.error || `CLI run ${receipt.outcome}`);
      if (receipt.outcome === 'completed' && receipt.finalText.trim() && !['timer', 'peer_handoff', 'approval', 'workspace'].includes(event.source)) store.enqueueOutbox({
        scopeKey: key, sessionId: session.id, channel: 'dashboard', kind: 'outcome', dedupeKey: `outcome:${event.id}`, payload: { text: receipt.finalText, diffStat: receipt.diffStat, harness: current.harness, runId: session.id },
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : 'CLI run failed';
      store.markEvent(event.id, 'failed', text);
      if (!settled) {
        try { this.options.onFailed?.(event, text, workFailureFromError(error) ?? (controller.signal.aborted ? 'interrupted' : undefined)); }
        catch { /* Preserve the failed inbox event even if a diagnostic observer is unavailable. */ }
      }
      if (session) {
        const current = store.getSession(session.id)!;
        current.status = store.listDeferred(key).some(call => call.sessionId === current.id && call.state === 'pending') ? 'waiting_approval' : 'idle';
        current.updatedAt = Date.now(); store.saveSession(current);
      }
      store.enqueueOutbox({ scopeKey: key, sessionId: session?.id ?? null, channel: 'dashboard', kind: 'alert', dedupeKey: `run-error:${key}:${text.slice(0, 200)}`, payload: { text, eventId: event.id } });
    } finally { clearTimeout(timer); }
  }
}
