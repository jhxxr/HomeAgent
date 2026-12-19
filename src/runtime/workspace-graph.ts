import { AppError } from '../shared/protocol.js';
import { maxPlannedModules, type IncrementalExecution, type RevisionBase, type ScopedModule, type Work, type WorkEvidence, type WorkResult, type WorkTask, type WorkTaskInput } from '../shared/workspace.js';

/** Both current acceptance and historical references use literal bindings.
 * The caller still has to verify the revision, run, tree and publication. */
export function evidenceMatchesCheck(check: Work['acceptanceConditions'][number], item: WorkEvidence) {
  if (!item.passed || !item.conditionIds.includes(check.id)) return false;
  if (check.verification === 'artifact') return item.kind === 'file' && (!check.artifactPath || item.path === check.artifactPath);
  const command = item.command;
  return item.kind === 'command' && command?.exitCode === 0 && (!check.command ||
    command.executable === check.command.executable && command.args.length === check.command.args.length
    && check.command.args.every((arg, index) => command.args[index] === arg));
}

export function validatePlan(input: Pick<Work, 'acceptanceConditions' | 'preferences'> & { tasks: WorkTaskInput[] }) {
  const ids = new Set(input.tasks.map(task => task.id)), conditions = new Set(input.acceptanceConditions.map(condition => condition.id));
  if (ids.size !== input.tasks.length || conditions.size !== input.acceptanceConditions.length) throw new AppError('invalid_plan', 'Module and condition IDs must be unique');
  if (input.tasks.some(item => item.writePaths) && (input.tasks.length > maxPlannedModules || input.tasks.some(item => !item.writePaths))) {
    throw new AppError('invalid_plan', `Scope every module and supply at most ${maxPlannedModules} modules when specifying writePaths`);
  }
  const reviews = input.tasks.filter(task => task.reviewHarness);
  if (reviews.length > 2 || reviews.some(task => task.kind !== 'implementation' || !input.preferences.allowedHarnesses.includes(task.reviewHarness!))
    || reviews.length && input.tasks.length + reviews.length + 1 > Math.min(64, input.preferences.maxRuns)) {
    throw new AppError('invalid_plan', 'Choose at most two allowed implementation reviews and reserve enough runs for all modules, reviews and delivery');
  }
  for (const task of input.tasks) {
    if (task.dependsOn.some(id => !ids.has(id) || id === task.id) || task.conditionIds.some(id => !conditions.has(id)) || task.harness && !input.preferences.allowedHarnesses.includes(task.harness)) throw new AppError('invalid_plan', 'Module dependency, condition or engine is outside this plan');
  }
  const visited = new Set<string>(), stack = new Set<string>(), ordered: string[] = [];
  const visit = (id: string) => {
    if (stack.has(id)) throw new AppError('invalid_plan', 'Module dependencies contain a cycle');
    if (visited.has(id)) return;
    stack.add(id); for (const dep of input.tasks.find(task => task.id === id)!.dependsOn) visit(dep);
    stack.delete(id); visited.add(id); ordered.push(id);
  };
  for (const id of ids) visit(id);
  for (const id of conditions) if (!input.tasks.some(task => task.conditionIds.includes(id))) throw new AppError('invalid_plan', `Acceptance condition ${id} must belong to a module`);
  return ordered;
}

export function planningTask(work: Pick<Work, 'planning' | 'preferences' | 'usage' | 'acceptanceConditions'>): WorkTask {
  const reviewer = work.planning?.reviewHarness;
  if (work.preferences.recheckFixes && !reviewer) throw new AppError('invalid_plan', '修复复验需要指定复核引擎。');
  if (reviewer && !work.preferences.allowedHarnesses.includes(reviewer)) throw new AppError('invalid_plan', 'Reviewer is outside the allowed engines');
  if (new Set(work.acceptanceConditions.map(item => item.id)).size !== work.acceptanceConditions.length) throw new AppError('invalid_plan', 'Condition IDs must be unique');
  if (work.preferences.maxRuns - work.usage.runs < 3 + Number(!!reviewer)) throw new AppError('invalid_plan', 'Reserve runs for planning, implementation, selected review and delivery');
  return {
    id: '__plan', kind: 'planning', title: '只读检查项目并安排分工', instructions: 'Propose a minimal execution graph, not implementation changes.',
    dependsOn: [], conditionIds: [], status: 'pending', attempts: 0, evidenceIds: [],
  };
}

/** The planner's own admission is already charged. Keep one final verification run and any pinned review. */
export function planningCapacity(work: Work) {
  return Math.max(0, Math.min(maxPlannedModules, work.preferences.maxRuns - work.usage.runs - 1 - Number(!!work.planning?.reviewHarness)));
}

const pathKey = (name: string) => name.normalize('NFC').toLowerCase();
function overlap(a: string, b: string) {
  const left = pathKey(a), right = pathKey(b);
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Fold only adjacent, single-consumer steps in a validated automatic plan.
 * Keep the consumer's identity, all of its checks, and the producer's inputs.
 * A directory overlap is sufficient to serialize, never sufficient to merge. */
function compactPlan(ordered: ScopedModule[]) {
  const edges = (item: ScopedModule) => [...item.dependsOn, ...item.serializedAfter ?? []];
  const result = [...ordered];
  for (let i = 1; i < result.length;) {
    const first = result[i - 1]!, last = result[i]!;
    const inputs = edges(last);
    if (first.conditionIds.length || !first.writePaths.length || inputs.length !== 1 || inputs[0] !== first.id
      || result.slice(i + 1).some(item => edges(item).includes(first.id))
      || first.writePaths.length !== last.writePaths.length
      || !first.writePaths.every(path => last.writePaths.includes(path)) || !last.writePaths.every(path => first.writePaths.includes(path))) {
      i++; continue;
    }
    const instructions = `${first.id} (${first.title}): ${first.instructions}\nThen ${last.id}: ${last.instructions}`;
    if (instructions.length > 8000) { i++; continue; }
    result.splice(i - 1, 2, { ...last, instructions, dependsOn: first.dependsOn, serializedAfter: first.serializedAfter });
  }
  return result;
}

export function compileModules(work: Work, proposed: NonNullable<WorkResult['modules']>) {
  const modules = proposed.map(item => ({ ...item, kind: 'implementation' as const }));
  const order = validatePlan({ ...work, tasks: modules });
  const owners = new Set<string>();
  for (const item of modules) {
    for (const id of item.conditionIds) {
      if (owners.has(id)) throw new AppError('invalid_plan', `完成条件 ${id} 只能分配给一个模块。`);
      owners.add(id);
    }
  }
  // Add only forward edges in topological order. Sharing a file or a directory
  // must consume the previous writer's reviewed output, not merely wait for it.
  const ordered = serializeWriters(modules, order);
  const result = work.preferences.economy ? compactPlan(ordered) : ordered;
  if (result.length > planningCapacity(work)) throw new AppError('invalid_plan', '分工超过剩余执行额度，须为复核和最终交付保留次数。');
  if (work.planning?.reviewHarness) {
    const last = result.at(-1)!;
    const consumed = new Set(result.flatMap(item => [...item.dependsOn, ...(item.serializedAfter ?? [])]));
    if (consumed.size !== result.length - 1) throw new AppError('invalid_plan', '指定了整体复核，须由一个末端模块汇总全部上游成果。');
    last.reviewHarness = work.planning.reviewHarness;
  }
  return result;
}

export function serializeWriters(modules: WorkTaskInput[], order: string[]): ScopedModule[] {
  const result: ScopedModule[] = [];
  const ancestors = new Map<string, Set<string>>();
  for (const id of order) {
    const item = modules.find(module => module.id === id)!;
    const writePaths = item.writePaths!;
    const before = new Set<string>(), serialized: string[] = [];
    const include = (dep: string) => { before.add(dep); for (const parent of ancestors.get(dep)!) before.add(parent); };
    item.dependsOn.forEach(include);
    for (const prior of [...result].reverse()) {
      if (before.has(prior.id) || !prior.writePaths.some(a => writePaths.some(b => overlap(a, b)))) continue;
      serialized.push(prior.id); include(prior.id);
    }
    ancestors.set(id, before);
    result.push({ ...item, writePaths, ...(serialized.length ? { serializedAfter: serialized } : {}) });
  }
  return result;
}

export function authoredModules(work: Work): WorkTaskInput[] {
  return work.tasks.filter(task => !/^(?:__|peer_|integrate_)/.test(task.id))
    .map(({ id, title, instructions, kind, dependsOn, conditionIds, harness, reviewHarness, writePaths }) =>
      ({ id, title, instructions, kind: kind as WorkTaskInput['kind'], dependsOn, conditionIds, harness, reviewHarness, writePaths }));
}

/** Reuse means reading files from one published commit, never importing a prior
 * task receipt, approval, session, or assertion into the current revision. */
export function revisionBase(work: Work): RevisionBase | undefined {
  const output = work.published;
  if (work.status !== 'completed' || !work.delivery?.runId || !output || output.manifest.workId !== work.id
    || output.manifest.revision !== work.revision || output.manifest.taskId !== work.delivery.taskId
    || output.treeOid !== work.delivery.treeOid || output.manifestDigest !== work.delivery.manifestDigest
    || work.tasks.some(task => task.status !== 'verified' && task.status !== 'reused')
    || !work.artifacts.some(item => item.revision === work.revision && item.published && item.bytes > 0)) return;
  const modules = authoredModules(work);
  if (!modules.length || modules.length > maxPlannedModules || modules.some(item => !item.writePaths)) return;
  return { revision: work.revision, commitOid: output.commitOid, treeOid: output.treeOid,
    modules: serializeWriters(modules, validatePlan({ ...work, tasks: modules })) };
}

/** Take a fixed point over downstream dependencies and both directions of path
 * overlap. A modified writer may invalidate a previously independent consumer. */
export function incrementalExecution(work: Work, base: RevisionBase, ids: string[], via: IncrementalExecution['via']): IncrementalExecution {
  const { modules, ...source } = base;
  if (base.revision !== work.revision - 1 || work.published?.commitOid !== base.commitOid || work.published.treeOid !== base.treeOid
    || !ids.length || ids.some(id => !modules.some(item => item.id === id))) {
    throw new AppError('invalid_plan', '增量分工与上一版已交付模块不匹配。', 409);
  }
  const affected = new Set(ids);
  // A required review must always inspect the current revision's actual output.
  for (const item of modules) if (item.reviewHarness) affected.add(item.id);
  let prior;
  do {
    prior = affected.size;
    for (const item of modules) {
      if (affected.has(item.id)) continue;
      if (item.dependsOn.some(dep => affected.has(dep)) || modules.some(other => affected.has(other.id)
        && other.writePaths.some(a => item.writePaths.some(b => overlap(a, b))))) affected.add(item.id);
    }
  } while (prior !== affected.size);
  const live = modules.filter(item => affected.has(item.id));
  if (live.length + live.filter(item => item.reviewHarness).length + 1 > work.preferences.maxRuns - work.usage.runs) {
    throw new AppError('invalid_plan', '剩余额度不足以完成受影响模块、指定复核和最终交付。', 409);
  }
  return { ...source, via, requestedTaskIds: ids, affectedTaskIds: live.map(item => item.id),
    reusedTaskIds: modules.filter(item => !affected.has(item.id)).map(item => item.id) };
}

export function plannedWrites(work: Work, task: WorkTask): string[] | undefined {
  if (task.kind === 'planning' || task.reviewFor || !work.tasks.some(item => item.writePaths)) return;
  if (task.kind === 'delivery' || task.kind === 'repair' || (task.integrationFor && work.planning?.reviewHarness
    && work.tasks.some(item => item.id === task.integrationFor && item.reviewHarness))) {
    return [...new Set(work.tasks.flatMap(item => item.status === 'reused' ? [] : item.writePaths ?? []))];
  }
  return task.writePaths ?? [];
}

/**
 * Never rewrite the user-authored dependencies: the next revision must be able
 * to drop all generated stages. The same resolved edges drive admission, Git
 * composition, delivery leaves and the executor's handoff.
 */
export function workspaceDependencies(work: Work, task: WorkTask): string[] {
  if (task.reviewFor || task.integrationFor || task.kind === 'delivery' || task.kind === 'repair') return task.dependsOn;
  return [...new Set([...task.dependsOn, ...(task.serializedAfter ?? [])].flatMap(id => {
    if (work.tasks.some(item => item.id === id && item.status === 'reused')) return [];
    const integration = work.tasks.find(item => item.integrationFor === id);
    if (integration) {
      const checks = work.tasks.filter(item => item.recheckOf && item.reviewFor === integration.id);
      return checks.length ? checks.map(item => item.id) : [integration.id];
    }
    const reviews = work.tasks.filter(item => item.reviewFor === id);
    return reviews.length ? reviews.map(item => item.id) : [id];
  }))];
}

export function dependenciesReady(work: Work, task: WorkTask): boolean {
  return workspaceDependencies(work, task).every(id => work.tasks.some(dep => dep.id === id && dep.status === 'verified'
    && (!dep.recheckOf || dep.handoff?.review?.verdict === 'pass')) && !!work.outputs?.[id]);
}

/** Score only dispatchable work. Follow the resolved graph, including writer
 * serialization and peer gates, without reordering the saved specification. */
export function readyWorkspaceTasks(work: Work, slots: number) {
  if (slots <= 0) return [];
  const waiting = new Set(work.decisions.filter(item => item.revision === work.revision && !item.answer).flatMap(item => item.taskIds));
  const pending = work.tasks.filter(item => item.status === 'pending' && !waiting.has(item.id));
  const ready = pending.filter(item => dependenciesReady(work, item));
  if (ready.length <= slots) return ready;
  const consumers = new Map<string, string[]>();
  for (const task of pending) {
    for (const id of workspaceDependencies(work, task)) {
      const children = consumers.get(id) ?? [];
      children.push(task.id); consumers.set(id, children);
    }
  }
  const depths = new Map<string, number>();
  const depth = (id: string): number => {
    if (!depths.has(id)) depths.set(id, 1 + Math.max(0, ...(consumers.get(id) ?? []).map(depth)));
    return depths.get(id)!;
  };
  // Stable ties retain the operator's ordering. Never preempt a live owner.
  return ready.sort((a, b) => depth(b.id) - depth(a.id)).slice(0, slots);
}

/** Fan all findings for one implementation into a single corrective writer. */
export function reviewCorrections(work: Work): WorkTask[] {
  const corrections: WorkTask[] = [];
  for (const parent of work.tasks.filter(item => item.kind === 'implementation')) {
    const reviews = work.tasks.filter(item => item.reviewFor === parent.id);
    if (!reviews.some(item => item.handoff?.review?.verdict === 'changes_requested')
      || !reviews.every(item => item.status === 'verified') || work.tasks.some(item => item.integrationFor === parent.id)) continue;
    corrections.push({
      id: `integrate_${reviews[0]!.id.slice('peer_'.length)}`, title: `修复复核问题：${parent.title}`, kind: 'integration', integrationFor: parent.id,
      instructions: 'Address the blocking findings in the direct review handoffs. Preserve unrelated edits, explain each correction, and verify the original requirements again. If a finding cannot be resolved, report a blocker instead of claiming completion.',
      dependsOn: reviews.map(item => item.id), conditionIds: [...parent.conditionIds], harness: parent.harness,
      writePaths: parent.writePaths,
      status: 'pending', attempts: 0, evidenceIds: [],
    });
  }
  return corrections;
}
