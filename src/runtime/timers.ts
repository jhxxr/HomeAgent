import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeStore } from './store.js';
import type { ProbeCommand, RuntimeLimits, RuntimeTimer, ScopeBinding } from './types.js';

const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const weekdays = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
function field(raw: string, min: number, max: number, names: string[] = [], offset = 0): Set<number> {
  const result = new Set<number>();
  const parsed = raw.toUpperCase().replace(/[A-Z]+/g, name => {
    const index = names.indexOf(name);
    if (index < 0) throw new Error('Invalid cron field name');
    return String(index + offset);
  });
  for (const part of parsed.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error('Invalid cron field');
    const range = match[1]!, step = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) throw new Error('Invalid cron step');
    const [start, end] = range === '*' ? [min, max] : range.includes('-') ? range.split('-').map(Number) : [Number(range), match[2] ? max : Number(range)];
    if (start === undefined || end === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < min || end > max || start > end) throw new Error('Invalid cron range');
    for (let value = start; value <= end; value += step) result.add(value);
  }
  return result;
}

function parseCron(expr: string) {
  if (typeof expr !== 'string') throw new Error('Invalid cron expression');
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron requires five fields');
  const minutes = field(parts[0]!, 0, 59), hours = field(parts[1]!, 0, 23), days = field(parts[2]!, 1, 31);
  const monthSet = field(parts[3]!, 1, 12, months, 1), week = field(parts[4]!, 0, 7, weekdays);
  if (week.has(7)) week.add(0);
  return { minutes, hours, days, monthSet, week, anyDay: parts[2] === '*', anyWeek: parts[4] === '*' };
}

/** Validates all five fields; multiple distinct minutes can trigger more than once in an hour. */
export function cronRequiresPrecheck(expr: string): boolean {
  return parseCron(expr).minutes.size > 1;
}

/** Five-field cron in the server's local timezone, strictly after `after`; DOM and DOW use standard OR semantics. */
export function nextCronRun(expr: string, after: number): number {
  if (typeof expr !== 'string' || !Number.isSafeInteger(after) || after < 0 || !Number.isFinite(new Date(after).getTime())) throw new Error('Invalid cron expression or clock');
  const { minutes, hours, days, monthSet, week, anyDay, anyWeek } = parseCron(expr);
  let cursor = Math.floor(after / 60000) * 60000 + 60000;
  const end = after + 8 * 366 * 86400000;
  while (cursor <= end) {
    const date = new Date(cursor);
    if (!monthSet.has(date.getMonth() + 1)) {
      cursor = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
      continue;
    }
    const dayMatch = days.has(date.getDate()), weekMatch = week.has(date.getDay());
    if (!(anyDay ? weekMatch : anyWeek ? dayMatch : dayMatch || weekMatch)) {
      cursor = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
      continue;
    }
    if (!hours.has(date.getHours())) { cursor += (60 - date.getMinutes()) * 60000; continue; }
    if (minutes.has(date.getMinutes())) return cursor;
    cursor += 60000;
  }
  throw new Error('Cron has no occurrence in the next eight years');
}

export function setFollowup(store: RuntimeStore, scopeKey: string, sessionId: string, delaySec: number, note: string, limits: RuntimeLimits): RuntimeTimer {
  if (!Number.isSafeInteger(delaySec) || delaySec < 1 || delaySec > 7 * 86400) throw new Error('Follow-up delay must be between 1 and 604800 seconds');
  if (typeof note !== 'string' || !note.trim() || note.length > 32768) throw new Error('Follow-up note is required and must fit in 32768 characters');
  if (!Number.isInteger(limits.maxFollowupsChain) || limits.maxFollowupsChain < 0 || limits.maxFollowupsChain > 5) throw new Error('Follow-up chain limit must be between zero and five');
  return store.transaction(() => {
    const session = store.getSession(sessionId);
    if (!session || session.scopeKey !== scopeKey) throw new Error('Session does not belong to this scope');
    if (session.followupDepth >= limits.maxFollowupsChain) throw new Error('Follow-up chain limit reached; human confirmation is required');
    if (store.listTimers(scopeKey).some(value => value.kind === 'follow_up' && value.sessionId === sessionId && value.enabled)) throw new Error('A follow-up is already pending for this session');
    const now = Date.now(), depth = session.followupDepth + 1;
    const value = store.putTimer({ id: randomUUID(), scopeKey, sessionId, kind: 'follow_up', cronExpr: null, intervalSec: null,
      precheck: null, lastHash: null, nextRunAt: now + delaySec * 1000, prompt: note, enabled: true, followupDepth: depth });
    session.followupDepth = depth;
    session.updatedAt = now;
    store.saveSession(session);
    return value;
  });
}

interface TimerOptions {
  probe?: (scope: ScopeBinding, command: ProbeCommand) => Promise<string>;
  onError?: (error: unknown) => void;
  now?: () => number;
}

export class TimerService {
  private interval?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private closed = false;
  constructor(private readonly store: RuntimeStore, private readonly options: TimerOptions = {}) {}
  start(): void {
    if (this.interval || this.closed) return;
    this.interval = setInterval(() => { void this.tick().catch(error => this.report(error)); }, 1000);
    this.interval.unref();
    void this.tick().catch(error => this.report(error));
  }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.active) this.active = this.process().finally(() => { this.active = undefined; });
    return this.active;
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    await this.active;
  }
  private report(error: unknown): void { try { this.options.onError?.(error); } catch { /* Observer failure must not consume a timer. */ } }
  private async process(): Promise<void> {
    const now = this.options.now?.() ?? Date.now();
    for (const due of this.store.dueTimers(now)) {
      if (this.closed) break;
      try {
        const scope = this.store.getScope(due.scopeKey);
        if (!scope?.enabled || due.kind === 'follow_up' && this.store.getSession(due.sessionId!)?.status === 'waiting_approval') continue;
        let hash = due.lastHash;
        if (due.precheck) {
          if (!this.options.probe) throw new Error('Schedule precheck requires an available Runner probe');
          const output = await this.options.probe(scope, due.precheck);
          if (typeof output !== 'string') throw new Error('Runner probe did not return a fingerprint');
          hash = /^[a-f\d]{64}$/i.test(output) ? output.toLowerCase() : createHash('sha256').update(output).digest('hex');
        }
        if (this.closed) break;
        const completedAt = Math.max(now, this.options.now?.() ?? Date.now());
        this.store.transaction(() => {
          const current = this.store.getTimer(due.id);
          // Re-check after the asynchronous Runner call; another poller/admin may have changed it.
          if (!current || JSON.stringify(current) !== JSON.stringify(due)
            || JSON.stringify(this.store.getScope(due.scopeKey)) !== JSON.stringify(scope)) return;
          const enabled = due.kind !== 'follow_up' && (due.cronExpr !== null || due.intervalSec !== null);
          const nextRunAt = !enabled ? due.nextRunAt : due.cronExpr ? nextCronRun(due.cronExpr, completedAt)
            : due.nextRunAt + (Math.floor((completedAt - due.nextRunAt) / (due.intervalSec! * 1000)) + 1) * due.intervalSec! * 1000;
          this.store.putTimer({ ...current, enabled, nextRunAt, lastHash: hash });
          if (due.precheck && due.lastHash === hash) return;
          this.store.enqueueEvent({ scopeKey: due.scopeKey, source: 'timer', dedupeKey: `${due.id}:${due.nextRunAt}`,
            sessionId: due.kind === 'follow_up' ? due.sessionId : null,
            payload: { timerId: due.id, kind: due.kind, text: due.prompt, prompt: due.prompt, followupDepth: due.followupDepth } }, completedAt);
        });
      } catch (error) { this.report(error); }
    }
  }
}
