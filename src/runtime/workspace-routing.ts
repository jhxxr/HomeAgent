import { AppError } from '../shared/protocol.js';
import { workMetricsSchema, type Work, type WorkRoute, type WorkRouteSample, type WorkRouteSignal, type WorkRun, type WorkTask } from '../shared/workspace.js';
import { workspaceDependencies } from './workspace-graph.js';
import { automaticOwner, unavailableEngines } from './workspace-failover.js';

type Engine = WorkRoute['harness'];
type Candidate = { sample: WorkRouteSample; score: number; promptBytes?: number };

const historyLimit = 8;
const minimumSamples = 2;

function median(values: number[]) {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : Math.round(values[mid - 1]! / 2 + values[mid]! / 2);
}

function candidate(harness: Engine, kind: WorkTask['kind'], revision: number, runs: WorkRun[]): Candidate {
  const seen = new Set<string>(), active = new Set<string>(), times: number[] = [], sizes: number[] = [], tokens: number[] = [];
  let passed = 0;
  for (const run of runs) {
    if (run.route?.harness !== harness) continue;
    if (run.status === 'running' && run.revision === revision) { active.add(run.eventId); continue; }
    if (seen.size >= historyLimit || run.status !== 'finished' || run.route.kind !== kind
      || typeof run.verified !== 'boolean' || run.outcome !== undefined && run.outcome !== 'completed'
      || run.diagnosis?.requiresInspection || run.metrics?.kind === 'runner' || run.route.model || run.route.thinking) continue;
    const execution = run.executionId ?? run.eventId;
    if (seen.has(execution)) continue;
    seen.add(execution);
    if (!run.verified) continue;
    passed++;
    // A resumed model has different context and may report whole-session
    // totals. Its verdict is useful, but its cost isn't a fresh-turn sample.
    if (run.route.reason === 'resume' || execution !== run.eventId) continue;
    const metrics = workMetricsSchema.safeParse(run.metrics).data;
    if (metrics?.kind !== 'adapter' || !metrics.promptBytes || !metrics.adapterMs) continue;
    times.push(metrics.adapterMs); sizes.push(metrics.promptBytes);
    if (metrics.usage) tokens.push(metrics.usage.inputTokens + metrics.usage.outputTokens);
  }
  const attempts = seen.size;
  return {
    sample: { harness, passed, attempts, active: active.size, measured: times.length,
      ...(times.length ? { medianMs: median(times) } : {}),
      ...(tokens.length && tokens.length === times.length ? { medianTokens: median(tokens) } : {}) },
    score: attempts < minimumSamples ? 0.5 : (1 + passed) / (2 + attempts),
    promptBytes: median(sizes),
  };
}

// Trace the effective checkout, not just the declared immediate parents.
// Reviews can replace a writer edge and a repair can stand in for its target.
function inputAuthors(work: Work, task: WorkTask) {
  const authors = new Set<Engine>();
  if (!['review', 'verification', 'delivery'].includes(task.kind)) return authors;
  const byId = new Map(work.tasks.map(item => [item.id, item]));
  const pending = task.kind === 'delivery' ? [...byId.keys()] : [...workspaceDependencies(work, task)];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!, source = byId.get(id);
    if (!source || seen.has(id)) continue;
    seen.add(id);
    if (source.route && ['implementation', 'integration', 'repair'].includes(source.kind)) authors.add(source.route.harness);
    if (task.kind === 'delivery') continue;
    const actual = work.outputs?.[id]?.manifest.taskId;
    if (typeof actual === 'string' && actual !== id) pending.push(actual);
    pending.push(...workspaceDependencies(work, source));
  }
  return authors;
}

/** Narrow a cohort in stages rather than pricing tokens in milliseconds.
 * Small differences stay ties, with configured order as the final fallback. */
function rank(candidates: Candidate[], economyWindow?: number) {
  const bestScore = Math.max(...candidates.map(item => item.score));
  const reliable = candidates.filter(item => item.score >= bestScore - 0.1);
  const leastBusy = Math.min(...reliable.map(item => item.sample.active));
  const idle = reliable.filter(item => item.sample.active === leastBusy);
  const decision = (choice: Candidate, by: WorkRouteSignal, peers: Candidate[]) => ({
    harness: choice.sample.harness, selection: { by, candidates: peers.map(item => item.sample) },
  });
  if (reliable.length === 1) return decision(reliable[0]!, 'history', candidates);
  if (idle.length === 1) return decision(idle[0]!, 'load', reliable);

  // Only compare like-sized prompts across all finalists. An unreported
  // counter never gives one engine an artificial cost of zero.
  const sizes = idle.map(item => item.promptBytes ?? 0);
  if (idle.every(item => item.sample.measured >= minimumSamples) && Math.max(...sizes) <= 1.5 * Math.min(...sizes)) {
    const fastest = Math.min(...idle.map(item => item.sample.medianMs!));
    const window = Math.max(fastest, economyWindow ?? Infinity);
    const quick = idle.filter(item => item.sample.medianMs! <= Math.min(window, fastest + Math.max(250, fastest * 0.2)));
    // A larger latency trade-off needs explicit opt-in, complete data and
    // adequate time in this admission, not just the total work allowance.
    const compare = economyWindow !== undefined && idle.every(item => item.sample.medianTokens !== undefined)
      ? idle.filter(item => item.sample.medianMs! <= Math.min(fastest * 2, window)) : quick;
    if (compare.every(item => item.sample.medianTokens !== undefined)) {
      const lowest = Math.min(...compare.map(item => item.sample.medianTokens!));
      const economical = compare.filter(item => item.sample.medianTokens! <= lowest + Math.max(128, lowest * 0.15));
      if (economical.length < compare.length) {
        const choice = economyWindow === undefined ? economical[0]! : economical.reduce((a, b) => a.sample.medianMs! <= b.sample.medianMs! ? a : b);
        return decision(choice, 'tokens', compare);
      }
    }
    if (quick.length < idle.length) return decision(quick[0]!, 'latency', idle);
  }
  if (idle.length < reliable.length) return decision(idle[0]!, 'load', reliable);
  if (reliable.length < candidates.length) return decision(idle[0]!, 'history', candidates);
  return { harness: idle[0]!.sample.harness, selection: undefined };
}

/** A deterministic, work-local policy. Never infer provider quality from a name,
 * send work outside the allowlist, or switch an existing session's engine. */
export function chooseWorkspaceRoute(work: Work, task: WorkTask, available: Engine[], projectDefault: Engine, runs: WorkRun[], resume?: Engine, reservedMs?: number): WorkRoute {
  const prefs = work.preferences;
  let candidates = [...new Set([projectDefault, ...prefs.allowedHarnesses])]
    .filter(engine => prefs.allowedHarnesses.includes(engine) && available.includes(engine));
  const requireCandidate = (harness: Engine) => {
    if (!candidates.includes(harness)) throw new AppError('work_engine_unavailable', `Required engine ${harness} is not available or allowed on this Runner`, 409);
  };
  const selected = (harness: Engine, reason: WorkRoute['reason']): WorkRoute => {
    requireCandidate(harness);
    const overrides = prefs.preferredHarness === harness || (!prefs.preferredHarness && !prefs.routing && !task.harness);
    return { harness, kind: task.kind, reason, ...(overrides && prefs.model ? { model: prefs.model } : {}),
      ...(overrides && prefs.thinking ? { thinking: prefs.thinking } : {}) };
  };
  if (task.route) {
    if (resume && resume !== task.route.harness) throw new AppError('approval_binding', 'Resumed execution must use its original engine', 409);
    requireCandidate(task.route.harness);
    const { selection, ...original } = task.route;
    return { ...original, reason: 'resume' };
  }
  if (task.failover) {
    if (resume || !automaticOwner(work, task) || task.failover.to === task.failover.from
      || unavailableEngines(work, runs, Date.now()).has(task.failover.to)) {
      throw new AppError('work_engine_unavailable', 'The reserved alternate is no longer eligible', 409);
    }
    return selected(task.failover.to, 'failover');
  }
  if (resume) return selected(resume, 'resume');
  if (task.harness) return selected(task.harness, 'assignment');
  if (prefs.preferredHarness) return selected(prefs.preferredHarness, 'preference');
  if (!candidates.length) throw new AppError('work_engine_unavailable', 'No authorized engine is available on this Runner', 409);
  let isolated = false;
  if (prefs.failover && prefs.routing === 'adaptive') {
    const unavailable = unavailableEngines(work, runs, Date.now());
    const healthy = candidates.filter(engine => !unavailable.has(engine));
    if (healthy.length && healthy.length < candidates.length) { candidates = healthy; isolated = true; }
  }
  const fallback = candidates[0]!;
  const fallbackReason = isolated ? 'isolation' : fallback === projectDefault ? 'default' : 'available';
  if (!prefs.routing || candidates.length === 1) return selected(fallback, fallbackReason);

  const authorId = task.integrationFor ?? task.repairFor;
  const author = work.tasks.find(item => item.id === authorId)?.route?.harness;
  if (author && candidates.includes(author)) return selected(author, 'author');
  const authors = inputAuthors(work, task);
  const independent = candidates.filter(engine => !authors.has(engine));
  const pool = independent.length ? independent : candidates;
  if (pool.length === 1) return selected(pool[0]!, 'independent');
  const local = runs.filter(run => run.workId === work.id && run.revision <= work.revision)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  const best = rank(pool.map(harness => candidate(harness, task.kind, work.revision, local)),
    prefs.economy ? Math.min(reservedMs ?? Infinity, prefs.maxWallTimeMs - work.usage.wallTimeMs) : undefined);
  const reason = pool.length < candidates.length ? 'independent' : best.selection?.by ?? fallbackReason;
  return { ...selected(best.harness, reason), ...(best.selection ? { selection: best.selection } : {}) };
}
