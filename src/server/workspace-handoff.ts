import type { Work, WorkTask } from '../shared/workspace.js';
import { workspaceDependencies } from '../runtime/workspace-graph.js';

const optional = <T>(items: T[]) => items.length ? items : undefined;

/** Keep the full product requirements visible. Only the owner of a check
 * needs the literal invocation. A peer inspects the author's assignment;
 * the planner, overall reviewer and final verifier need the whole contract. */
export function assignmentChecks(work: Work, task: WorkTask) {
  const sourceId = task.reviewFor ?? task.integrationFor;
  const input = sourceId ? work.tasks.find(item => item.id === sourceId) : undefined;
  const source = task.recheckOf && input?.integrationFor ? work.tasks.find(item => item.id === input.integrationFor) : input;
  const overall = task.kind === 'planning' || task.kind === 'delivery' || work.delivery?.taskId === task.id
    || task.kind === 'review' && !source || task.kind === 'verification' && !task.conditionIds.length
    || source && work.planning?.reviewHarness && source.reviewHarness === work.planning.reviewHarness;
  if (overall) return { acceptanceConditions: work.acceptanceConditions };
  const owned = new Set([...task.conditionIds, ...(source?.conditionIds ?? [])]);
  const acceptanceConditions = work.acceptanceConditions.filter(item => owned.has(item.id));
  const otherRequirements = work.acceptanceConditions.filter(item => !owned.has(item.id))
    .map(({ id, text, artifactPath }) => ({ id, text, artifactPath }));
  return { acceptanceConditions, otherModuleRequirements: optional(otherRequirements) };
}

/** Take one receipt per source before taking a second from any source.
 * Completion order must not let a verbose sibling evict every other input. */
function samples<T extends { taskId: string }>(order: string[], rows: T[], bytes: number) {
  const groups = new Map(order.map(id => [id, [] as T[]]));
  for (const item of rows) groups.get(item.taskId)?.push(item);
  const selected: T[] = [];
  let available = bytes - 1; // Opening bracket; each item includes one comma or the closing bracket.
  for (let index = 0; index < 24; index++) {
    let more = false;
    for (const group of groups.values()) {
      const item = group[index];
      if (!item) continue;
      more = true;
      const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (cost > available) continue;
      available -= cost; selected.push(item);
      if (selected.length === 24) return selected;
    }
    if (!more) break;
  }
  return optional(selected);
}

export function upstreamContext(work: Work, task: WorkTask) {
  const inputs = workspaceDependencies(work, task);
  if (!inputs.length) return;
  const byId = new Map(work.tasks.map(item => [item.id, item]));
  const upstream = new Set([...inputs, ...task.dependsOn]);
  const corrected = new Map<string, string>();
  for (const id of inputs) {
    const source = byId.get(id);
    if (source?.reviewFor) {
      upstream.add(source.reviewFor);
      const fix = source.recheckOf && byId.get(source.reviewFor);
      if (fix && fix.integrationFor) upstream.delete(fix.integrationFor);
    }
    if (!task.recheckOf && source?.integrationFor && source.status === 'verified') {
      // Keep the actual verdict and its relationship to the correction, not
      // the obsolete author's file list and contradictory pre-fix summaries.
      corrected.set(source.integrationFor, id);
      for (const review of source.dependsOn) {
        upstream.add(review); corrected.set(review, id);
      }
    }
  }
  const owners = new Map<string, WorkTask>();
  const artifactIds = new Set<string>();
  const handoffs = [];
  for (const item of work.tasks) {
    if (!upstream.has(item.id) || item.status !== 'verified') continue;
    const correctedBy = corrected.get(item.id);
    if (correctedBy && !item.handoff?.review) continue;
    const sourceId = work.outputs?.[item.id]?.manifest.taskId;
    const source = typeof sourceId === 'string' ? byId.get(sourceId) : undefined;
    const actual = source?.repairFor === item.id && source.status === 'verified' ? source : item;
    // A repair and its logical target can both be delivery leaves, but they
    // point at one immutable tree, one summary and one set of receipts.
    if (owners.has(actual.id)) continue;
    if (!correctedBy) {
      owners.set(actual.id, actual);
      for (const id of actual.handoff?.artifactIds ?? []) artifactIds.add(id);
    }
    handoffs.push({ taskId: item.id, sourceTaskId: actual.id === item.id ? undefined : actual.id,
      conditionIds: task.reviewFor === item.id ? item.conditionIds : undefined,
      summary: correctedBy ? undefined : actual.handoff?.summary, review: actual.handoff?.review, correctedBy });
  }
  const order = [...owners.keys()];
  const artifacts = work.artifacts.filter(item => item.revision === work.revision && artifactIds.has(item.id))
    .map(({ taskId, path, title, mediaType }) => ({ taskId, path, title: title === path ? undefined : title, mediaType }));
  // These are discovery hints, not fresh proof. Never forward another
  // execution's command, arguments, raw output, file contents or session IDs.
  const evidence = work.evidence.flatMap(item => {
    const owner = owners.get(item.taskId);
    if (!owner?.runId || owner.runId !== item.runId || item.revision !== work.revision) return [];
    const output = work.outputs?.[owner.id];
    if (output && (item.treeOid !== output.treeOid || item.manifestDigest !== output.manifestDigest)) return [];
    const description = item.summary === owner.handoff?.summary ? undefined : item.summary;
    const preview = description && description.length > 160 ? Array.from(description).slice(0, 160).join('') : description;
    const summary = preview === description ? description : preview + '…';
    return [{ taskId: item.taskId, conditionIds: optional(item.conditionIds), summary,
      passed: item.passed, path: item.path, exitCode: item.command?.exitCode }];
  });
  return {
    inputs, handoffs: optional(handoffs),
    artifacts: samples(order, artifacts, 4096), evidence: samples(order, evidence, 8192),
  };
}
