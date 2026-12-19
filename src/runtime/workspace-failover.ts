import type { WorkFailure } from '../shared/workspace-failure.js';
import type { Work, WorkFailover, WorkRoute, WorkRun, WorkTask } from '../shared/workspace.js';
import { workspaceBudget } from './workspace-budget.js';

type Engine = WorkRoute['harness'];
const quarantineMs = 5 * 60 * 1000;
/** Server-only admission context. Neither the model nor the Runner supplies
 * the replacement list, preference version or authorization revision. */
export type FailoverOffer = {
  safety: WorkFailover['safety']; available: Engine[]; preferencesVersion: number; scopeVersion: number;
};

export function automaticOwner(work: Work, task: WorkTask) {
  return !!work.preferences.failover && work.preferences.routing === 'adaptive'
    && !work.preferences.preferredHarness && !work.preferences.model && !work.preferences.thinking
    && !task.harness && !task.reviewFor && !task.integrationFor && !task.repairFor
    && work.delivery?.taskId !== task.id && (task.kind === 'implementation' || task.kind === 'planning');
}

export function mayOfferFailover(work: Work, task: WorkTask) {
  return automaticOwner(work, task) && !task.failover && task.attempts === 1 && task.status === 'running'
    && workspaceBudget(work).spare > 0;
}

/** Quarantine is local to one revision, based on structured terminal
 * failures. It never moves a live owner or changes a required reviewer. */
export function unavailableEngines(work: Work, runs: WorkRun[], now: number) {
  const unavailable = new Set<Engine>();
  for (const run of runs) {
    if (run.workId !== work.id || run.revision !== work.revision || run.status !== 'finished' || run.outcome !== 'failed'
      || !run.route || !run.finishedAt || run.finishedAt > now || now - run.finishedAt >= quarantineMs
      || run.executionId !== run.eventId || !['implementation', 'planning'].includes(run.route.kind)
      || ['assignment', 'preference', 'resume'].includes(run.route.reason) || !run.diagnosis) continue;
    const code = run.diagnosis.code;
    if (code === 'engine_unavailable' && run.metrics?.kind === 'runner'
      || (code === 'network' || code === 'quota') && run.metrics?.kind === 'adapter') unavailable.add(run.route.harness);
  }
  return unavailable;
}

export function planFailover(work: Work, task: WorkTask, run: WorkRun, cause: WorkFailure | undefined,
  offer: FailoverOffer, runs: WorkRun[], now: number): WorkFailover | undefined {
  if (!mayOfferFailover(work, task) || !run.startedAt || !run.route || run.route.harness !== task.route?.harness
    || run.route.kind !== task.kind || ['assignment', 'preference', 'resume', 'failover'].includes(run.route.reason)
    || run.sessionId !== task.ownerSessionId || task.runId !== run.eventId || run.executionId !== run.eventId
    || run.revision !== work.revision || run.status !== 'running' || (work.preferencesVersion ?? 0) !== offer.preferencesVersion
    || work.decisions.some(item => item.revision === work.revision && !item.answer && item.taskIds.includes(task.id))) return;
  if (cause !== 'engine_unavailable' && cause !== 'network' && cause !== 'quota') return;
  const safe = offer.safety === 'not_started'
    ? cause === 'engine_unavailable' && run.metrics?.kind === 'runner'
    : offer.safety === 'unchanged_plan' && task.kind === 'planning' && !!work.base
      && (cause === 'network' || cause === 'quota') && run.metrics?.kind === 'adapter';
  if (!safe) return;
  const reserved = runs.reduce((sum, item) => sum + (item.eventId !== run.eventId && item.status === 'running' ? item.reservedWallTimeMs ?? 0 : 0), 0);
  if (work.preferences.maxWallTimeMs - work.usage.wallTimeMs - reserved - Math.max(0, now - run.startedAt) < 1000) return;
  const from = run.route.harness, unavailable = unavailableEngines(work, runs, now);
  const to = work.preferences.allowedHarnesses.find(engine => engine !== from && offer.available.includes(engine) && !unavailable.has(engine));
  return to && { from, to, cause, safety: offer.safety };
}
