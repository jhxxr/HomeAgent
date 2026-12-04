import type { RuntimeStore } from '../../runtime/store.js';
import type { RuntimeEvent, RuntimeSession, ScopeBinding } from '../../runtime/types.js';
import type { RunFinished } from '../../shared/protocol-v2.js';

interface Options {
  store: RuntimeStore;
  canDrain: (scopeKey: string) => boolean;
  execute: (scope: ScopeBinding, event: RuntimeEvent, session: RuntimeSession, signal: AbortSignal) => Promise<RunFinished>;
  maxRunsPerHour: number;
  timeoutMs: number;
}
interface Job { promise: Promise<void>; requested: boolean; controller?: AbortController }

/** The Server serializes durable events; the Runner owns the complete CLI turn. */
export class InboxWorker {
  private jobs = new Map<string, Job>();
  private paused = new Set<string>();
  private closed = false;
  constructor(private options: Options) {}
  activeScopeKeys() { return [...this.jobs.keys()]; }
  wake(key: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.paused.delete(key);
    const active = this.jobs.get(key);
    if (active) { active.requested = true; return active.promise; }
    const job: Job = { promise: Promise.resolve(), requested: true };
    this.jobs.set(key, job);
    job.promise = Promise.resolve().then(() => this.drain(key, job));
    return job.promise;
  }
  async cancelScope(key: string) {
    this.paused.add(key);
    const job = this.jobs.get(key);
    job?.controller?.abort(new Error('Scope authority changed'));
    if (job) await Promise.allSettled([job.promise]);
  }
  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) job.controller?.abort(new Error('Server shutdown'));
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise));
  }
  private async drain(key: string, job: Job) {
    const store = this.options.store;
    try {
      do {
        job.requested = false;
        while (!this.closed && !this.paused.has(key) && this.options.canDrain(key)) {
          // Do not claim work that cannot start in this hour. The durable queue remains intact.
          if (store.runsStarted(key) >= this.options.maxRunsPerHour) {
            store.enqueueOutbox({ scopeKey: key, sessionId: null, channel: 'dashboard', kind: 'alert', dedupeKey: `run-limit:${key}:${Math.floor(Date.now() / 3600000)}`, payload: { text: 'This project reached its hourly run limit. Pending events will resume in the next hour.' } });
            break;
          }
          const event = store.claimNextPendingEvent(key, Date.now(), true);
          if (!event) break;
          const controller = new AbortController(); job.controller = controller;
          const timer = setTimeout(() => controller.abort(new Error('CLI run time limit exceeded')), this.options.timeoutMs).unref();
          let session: RuntimeSession | undefined;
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
            if (!store.reserveRun(key, this.options.maxRunsPerHour)) { store.markEvent(event.id, 'pending'); break; }
            const receipt = await this.options.execute(scope, event, session, controller.signal);
            const current = store.getSession(session.id)!;
            current.status = receipt.outcome === 'deferred' ? 'waiting_approval' : 'idle';
            current.vendorSessionId = receipt.vendorSessionId || current.vendorSessionId;
            current.lastSummary = receipt.finalText.slice(0, 16384);
            current.lastDiffStat = receipt.diffStat?.slice(0, 16384);
            current.turnCount = (current.turnCount ?? 0) + 1;
            current.updatedAt = Date.now(); store.saveSession(current);
            const failed = receipt.outcome === 'failed' || receipt.outcome === 'cancelled';
            store.markEvent(event.id, failed ? 'failed' : 'done', receipt.error);
            if (failed) throw new Error(receipt.error || `CLI run ${receipt.outcome}`);
            if (receipt.outcome === 'completed' && receipt.finalText.trim() && !['timer', 'peer_handoff', 'approval'].includes(event.source)) store.enqueueOutbox({
              scopeKey: key, sessionId: session.id, channel: 'dashboard', kind: 'outcome', dedupeKey: `outcome:${event.id}`, payload: { text: receipt.finalText, diffStat: receipt.diffStat, harness: current.harness, runId: session.id },
            });
          } catch (error) {
            const text = error instanceof Error ? error.message : 'CLI run failed';
            store.markEvent(event.id, 'failed', text);
            if (session) {
              const current = store.getSession(session.id)!;
              current.status = store.listDeferred(key).some(call => call.sessionId === current.id && call.state === 'pending') ? 'waiting_approval' : 'idle';
              current.updatedAt = Date.now(); store.saveSession(current);
            }
            store.enqueueOutbox({ scopeKey: key, sessionId: session?.id ?? null, channel: 'dashboard', kind: 'alert', dedupeKey: `run-error:${key}:${text.slice(0, 200)}`, payload: { text, eventId: event.id } });
          } finally { clearTimeout(timer); job.controller = undefined; }
        }
      } while (job.requested && !this.closed && !this.paused.has(key));
    } finally { if (this.jobs.get(key) === job) this.jobs.delete(key); }
  }
}
