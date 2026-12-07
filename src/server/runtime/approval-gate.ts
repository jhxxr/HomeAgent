import { randomUUID } from 'node:crypto';
import { approvalDigest } from '../../shared/approval-digest.js';
import type { DeferredCall, RuntimeEvent, HarnessKind } from '../../runtime/types.js';
import { RuntimeStore } from '../../runtime/store.js';
import { APPROVAL_HOT_WAIT_MS, DEFERRED_APPROVAL_TTL_MS } from './limits.js';

export interface ApprovalRequest {
  eventId: string;
  sessionId: string;
  scopeKey: string;
  harness: HarnessKind;
  toolName: string;
  toolArgs: Record<string, unknown>;
  worktreePath: string;
  riskReason: string;
  diffPreview?: unknown;
}
export interface ApprovalGateOptions { hotWaitMs?: number; ttlMs?: number }
export interface ApprovalDecision { decision: 'allow' | 'deny' | 'defer'; approvalId?: string }
export interface OneShotApproval { cmdDigest: string; expiresAt: number }

interface HotWaiter {
  resolve: (decision: ApprovalDecision['decision']) => void;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  origin: RuntimeEvent;
  signal?: AbortSignal;
  abort?: () => void;
}

/** Persists approval requests immediately, then waits briefly before switching to event-based recovery. */
export class ApprovalGate {
  private readonly waiters = new Map<string, HotWaiter>();
  private readonly hotWaitMs: number;
  private readonly ttlMs: number;
  private closed = false;

  constructor(private readonly store: RuntimeStore, options: ApprovalGateOptions = {}) {
    this.hotWaitMs = options.hotWaitMs ?? APPROVAL_HOT_WAIT_MS;
    this.ttlMs = options.ttlMs ?? DEFERRED_APPROVAL_TTL_MS;
    if (!Number.isSafeInteger(this.hotWaitMs) || this.hotWaitMs < 0 || this.hotWaitMs > APPROVAL_HOT_WAIT_MS) throw new Error('Invalid approval hot-wait duration');
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1 || this.ttlMs > DEFERRED_APPROVAL_TTL_MS) throw new Error('Invalid deferred approval TTL');
  }

  async ask(input: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> {
    if (this.closed) throw new Error('Approval gate is closed');
    const origin = this.store.getEvent(input.eventId);
    const session = this.store.getSession(input.sessionId);
    if (!origin || origin.scopeKey !== input.scopeKey || origin.sessionId !== input.sessionId
      || !session || session.scopeKey !== input.scopeKey) throw new Error('Approval event and session do not match the requested scope');
    const cmdDigest = approvalDigest(input.toolName, input.toolArgs, input.worktreePath);
    const now = Date.now();
    const expiresAt = now + this.ttlMs;
    if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid approval expiry');
    const preview: Record<string, unknown> = {
      localHarness: true,
      eventId: input.eventId,
      harness: input.harness,
      worktreePath: input.worktreePath,
      cmdDigest,
      ...(input.diffPreview !== undefined ? { diffPreview: input.diffPreview } : {}),
    };

    const call = this.store.transaction(() => {
      const currentOrigin = this.store.getEvent(input.eventId);
      const currentSession = this.store.getSession(input.sessionId);
      if (!currentOrigin || currentOrigin.scopeKey !== input.scopeKey || currentOrigin.sessionId !== input.sessionId
        || !currentSession || currentSession.scopeKey !== input.scopeKey) {
        throw new Error('Approval event and session do not match the requested scope');
      }
      if (currentSession.harness !== undefined && currentSession.harness !== input.harness) throw new Error('Approval harness does not match the session harness');
      if (currentSession.harness === undefined) this.store.saveSession({ ...currentSession, harness: input.harness, updatedAt: now });
      const created = this.store.createDeferred({
        scopeKey: input.scopeKey, sessionId: input.sessionId, toolUseId: randomUUID(), toolName: input.toolName,
        toolArgs: input.toolArgs, riskReason: input.riskReason, preview, expiresAt,
      });
      this.store.enqueueOutbox({
        scopeKey: input.scopeKey, sessionId: input.sessionId, channel: 'dashboard', kind: 'approval_card',
        dedupeKey: `approval:${created.id}`,
        payload: {
          approvalId: created.id, eventId: input.eventId, scopeKey: input.scopeKey, sessionId: input.sessionId,
          harness: input.harness, toolName: input.toolName, toolArgs: input.toolArgs, worktreePath: input.worktreePath,
          riskReason: input.riskReason, cmdDigest, expiresAt,
          ...(input.diffPreview !== undefined ? { diffPreview: input.diffPreview } : {}),
        },
      }, now);
      return created;
    });

    const decision = await new Promise<ApprovalDecision['decision']>(resolve => {
      const deadline = Math.min(now + this.hotWaitMs, call.expiresAt);
      const timer = setTimeout(() => this.timeoutHotWait(call.id), Math.max(0, deadline - Date.now()));
      const waiter: HotWaiter = { resolve, timer, deadline, origin, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.abort = () => this.finishHotWait(call.id, 'defer');
        signal.addEventListener('abort', waiter.abort, { once: true });
      }
      this.waiters.set(call.id, waiter);
      if (signal?.aborted || this.closed) this.finishHotWait(call.id, 'defer');
    });
    return { decision, approvalId: call.id };
  }

  resolve(id: string, decision: 'approved' | 'rejected', note?: string): { call: DeferredCall; event?: RuntimeEvent } {
    if (decision !== 'approved' && decision !== 'rejected') throw new Error('Invalid approval decision');
    const now = Date.now();
    let waiter = this.waiters.get(id);
    // Timers can be delayed by a busy event loop. Presence in the map is not an authorization deadline.
    if (waiter && (waiter.deadline <= now || waiter.signal?.aborted)) {
      this.finishHotWait(id, 'defer');
      waiter = undefined;
    }
    if (waiter) {
      try {
        const hot = waiter;
        const call = this.store.transaction(() => {
          const current = this.store.getEvent(hot.origin.id);
          const deferred = this.store.getDeferred(id);
          const session = deferred && this.store.getSession(deferred.sessionId);
          // Recovery or a replaced execution context invalidates the old live
          // callback. Keep the decision on the durable cold-resume path instead.
          if (!current || !['pending', 'running'].includes(current.status)
            || hot.origin.status === 'running' && (current.status !== 'running' || current.startedAt !== hot.origin.startedAt)
            || !deferred || current.scopeKey !== deferred.scopeKey
            || current.sessionId !== deferred.sessionId || session?.harness !== deferred.preview.harness
            || session?.worktreePath !== deferred.preview.worktreePath) return;
          return this.store.resolveDeferredHot(id, decision, note, now);
        });
        if (call) {
          this.finishHotWait(id, decision === 'approved' ? 'allow' : 'deny');
          return { call };
        }
        this.finishHotWait(id, 'defer');
      } catch (error) {
        if (this.store.getDeferred(id)?.state !== 'pending') this.finishHotWait(id, 'defer');
        throw error;
      }
    }
    return this.store.resolveDeferred(id, decision, now, note);
  }

  /** Claims an approved cold-resume event exactly once after validating its durable routing. */
  claimResume(event: RuntimeEvent): OneShotApproval | undefined {
    if (this.closed || !event || event.source !== 'approval' || typeof event.payload?.deferredId !== 'string'
      || event.payload.decision !== 'approved') return undefined;
    return this.store.transaction(() => {
      const now = Date.now();
      const persisted = this.store.getEvent(event.id);
      if (!persisted || persisted.id !== event.id || persisted.source !== 'approval'
        || !['pending', 'running'].includes(persisted.status)
        || persisted.scopeKey !== event.scopeKey || persisted.sessionId !== event.sessionId
        || persisted.dedupeKey !== event.dedupeKey || JSON.stringify(persisted.payload) !== JSON.stringify(event.payload)) return undefined;

      const call = this.store.getDeferred(event.payload.deferredId as string);
      if (!call || call.state !== 'resolved' || call.decision !== 'approved' || event.dedupeKey !== call.id
        || call.scopeKey !== event.scopeKey || call.sessionId !== event.sessionId || call.expiresAt <= now) return undefined;
      if (call.preview.localHarness !== true || !this.store.getScope(call.scopeKey)?.enabled) return undefined;
      const harness = call.preview.harness;
      const worktreePath = call.preview.worktreePath;
      if ((harness !== 'claude' && harness !== 'codex' && harness !== 'pi') || typeof worktreePath !== 'string') return undefined;
      const session = this.store.getSession(call.sessionId);
      if (!session || session.scopeKey !== call.scopeKey || session.harness !== harness || session.worktreePath !== worktreePath) return undefined;
      const originalEventId = call.preview.eventId;
      if (typeof originalEventId !== 'string') return undefined;
      const original = this.store.getEvent(originalEventId);
      if (!original || original.scopeKey !== call.scopeKey || original.sessionId !== call.sessionId) return undefined;
      const cmdDigest = call.preview.cmdDigest;
      if (typeof cmdDigest !== 'string' || !/^[a-f\d]{64}$/i.test(cmdDigest)) return undefined;
      try {
        if (approvalDigest(call.toolName, call.toolArgs, worktreePath) !== cmdDigest) return undefined;
      } catch { return undefined; }
      if (!this.store.beginDeferred(call.id, now)) return undefined;
      return { cmdDigest, expiresAt: call.expiresAt };
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.waiters.keys()) this.finishHotWait(id, 'defer');
  }

  private timeoutHotWait(id: string): void {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    // Elapsed timers can precede the wall-clock deadline; do not release an expiry wait early.
    const remaining = waiter.deadline - Date.now();
    if (remaining > 0) {
      waiter.timer = setTimeout(() => this.timeoutHotWait(id), remaining);
      return;
    }
    this.finishHotWait(id, 'defer');
  }

  private finishHotWait(id: string, decision: ApprovalDecision['decision']): void {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.abort) waiter.signal.removeEventListener('abort', waiter.abort);
    waiter.resolve(decision);
  }
}
