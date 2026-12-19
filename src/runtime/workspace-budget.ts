import { z } from 'zod';
import { AppError } from '../shared/protocol.js';
import type { Work } from '../shared/workspace.js';

export const increaseBudgetSchema = z.object({
  requestKey: z.string().uuid(), expectedRevision: z.number().int().positive(),
  expectedMaxRuns: z.number().int().min(1).max(100), expectedRuns: z.number().int().min(0).max(100),
  maxRuns: z.number().int().min(2).max(100),
}).strict().refine(input => input.maxRuns > input.expectedMaxRuns, 'Increase the total, not the amount spent');

/** Lower bound on additional admissions, not vendor calls or a price.
 * Running owners were charged by start(); queued owners were not. A repair
 * takes over a blocked task, and publishing a human-accepted candidate is free. */
export function workspaceBudget(work: Work) {
  const remaining = Math.max(0, work.preferences.maxRuns - work.usage.runs);
  const reviewing = work.decisions.some(item => item.revision === work.revision && item.acceptance && !item.answer);
  const replaced = new Set(work.tasks.flatMap(task => task.repairFor ? [task.repairFor] : []));
  let required = work.delivery ? 0 : 1;
  for (const task of work.tasks) {
    if (replaced.has(task.id)) continue;
    if (task.kind === 'planning') required += 1 + Number(!!work.planning?.reviewHarness);
    if (task.status !== 'running' && task.status !== 'verified' && task.status !== 'reused') required++;
  }
  if (reviewing || work.status === 'completed') required = 0;
  const spare = remaining - required;
  const configured = work.preferences.maxConcurrentTasks ?? 2;
  // Limit speculative starts when a single extra attempt could consume
  // the delivery allowance. Never preempt an existing checkout owner.
  const concurrency = work.preferences.economy ? Math.min(configured, Math.max(1, spare + 1)) : configured;
  return { remaining, required, spare, concurrency };
}

export function checkRequiredRuns(work: Work) {
  const { remaining, required } = workspaceBudget(work);
  if (remaining < required) throw new AppError('work_budget_shortfall',
    `本版至少还需 ${required} 次执行，当前剩余 ${remaining} 次。请核对总额度或调整分工。`, 409);
}

/** A target for the planner, not grounds for throwing out a valid graph.
 * Several checks of one file are not several independent deliverables. */
export function planningTarget(work: Work, capacity: number) {
  const files = new Set<string>(), commands = new Set<string>();
  let unbound = 0;
  for (const check of work.acceptanceConditions) {
    if (check.artifactPath) files.add(check.artifactPath);
    else if (check.command) commands.add(JSON.stringify([check.command.executable, check.command.args]));
    else unbound++;
  }
  const streams = (files.size || commands.size) + unbound;
  const target = streams > 1 && work.planning?.reviewHarness ? streams + 1 : streams;
  return Math.min(capacity, Math.max(1, Math.min(4, target)));
}

/** The bridge enforces the same policy as the prompt. A requested review
 * is already in the graph and never passes through this optional gate. */
export function optionalReviewAllowed(work: Work) {
  if (work.preferences.recheckFixes && workspaceBudget(work).spare < 3) return false;
  if (!work.preferences.economy) return true;
  if (work.tasks.some(task => task.reviewFor || task.kind === 'review')) return false;
  if (work.tasks.filter(task => task.kind === 'implementation' && task.status !== 'reused').length <= 1
    && work.acceptanceConditions.every(check => check.artifactPath || check.command)) return false;
  return workspaceBudget(work).spare >= 2; // peer and one possible correction
}
