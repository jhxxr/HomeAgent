import type { Work, WorkResult, WorkTask } from '../shared/workspace.js';

/** Only reviewers who raised blockers get another turn. The new review is
 * a distinct, read-only owner of the correction's immutable output. */
export function correctionChecks(work: Work, fix: WorkTask): WorkTask[] {
  if (!work.preferences.recheckFixes) return [];
  return work.tasks.filter(review => fix.dependsOn.includes(review.id) && review.reviewFor === fix.integrationFor
    && review.handoff?.review?.verdict === 'changes_requested').map(review => ({
    id: `peer_check_${review.id.slice('peer_'.length)}`, title: `修复复验：${review.title.replace(/^复核：/, '')}`,
    kind: 'review', harness: review.harness, reviewFor: fix.id, recheckOf: review.id,
    dependsOn: [fix.id], conditionIds: [], status: 'pending', attempts: 0, evidenceIds: [],
    instructions: 'Reinspect the corrected tree. Check every recheckTarget against the actual files. Report all remaining blockers, including regressions.',
  }));
}

/** Stable within the original review. Only the Server assigns evidence keys.
 * A rejected round supplies additional context, not replacement acceptance criteria. */
export function recheckTargets(work: Work, check: WorkTask) {
  const review = work.tasks.find(item => item.id === check.recheckOf);
  const verdict = review?.handoff?.review;
  if (!review || verdict?.verdict !== 'changes_requested') return [];
  const fix = work.tasks.find(item => item.id === check.reviewFor);
  const feedback = fix?.rework?.feedback.find(item => item.reviewId === review.id)?.findings ?? [];
  // Keep original ordinals even for repeated comments. At most eight
  // originals plus eight current follow-ups fit one evidence receipt.
  const targets = [...verdict.findings, ...feedback.filter(text => !verdict.findings.includes(text))];
  return targets.map((text, index) => ({ id: `finding_${index + 1}`, text }));
}

export function recheckError(work: Work, task: WorkTask, result: WorkResult) {
  const original = work.tasks.find(item => item.id === task.recheckOf);
  const fix = work.tasks.find(item => item.id === task.reviewFor);
  if (!original?.harness || original.harness !== task.harness || original.status !== 'verified'
    || !fix?.integrationFor || fix.integrationFor !== original.reviewFor || fix.status !== 'verified'
    || !fix.dependsOn.includes(original.id) || original.ownerSessionId === task.ownerSessionId || fix.ownerSessionId === task.ownerSessionId) {
    return '复验与原复核、修复模块或独立会话不匹配。';
  }
  const targets = recheckTargets(work, task);
  if (!targets.length || !result.evidence.length || result.evidence.some(item => item.conditionIds.length)) {
    return '复验需要当前修复快照中非空文件的证据，不能混用命令、失败或待确认事项。';
  }
  if (result.review?.verdict === 'pass' && targets.some(target => !result.evidence.some(item => item.id === target.id))) {
    return '复验未逐条提供与问题编号对应的文件证据。';
  }
}

/** Wait for all reviewers before invalidating a rejected snapshot. Reuse
 * only the writer's checkout. Old reports remain in work_runs and evidence;
 * none of the votes (including passes) are transferable to a new tree. */
export function rejectedCorrections(work: Work) {
  const rejected: WorkTask[] = [];
  for (const fix of work.tasks.filter(item => item.integrationFor && item.status === 'verified')) {
    const checks = work.tasks.filter(item => item.reviewFor === fix.id && item.recheckOf);
    const output = work.outputs?.[fix.id];
    if (!output || !checks.length || !checks.every(item => item.status === 'verified')) continue;
    const feedback = checks.flatMap(check => check.handoff?.review?.verdict === 'changes_requested'
      ? [{ reviewId: check.recheckOf!, findings: check.handoff.review.findings }] : []);
    if (!feedback.length) continue;
    // A passing peer must still check its previous concerns after another
    // reviewer sends the shared fix back to its writer.
    const latest = new Map(fix.rework?.feedback.map(item => [item.reviewId, item]));
    for (const item of feedback) latest.set(item.reviewId, item);
    fix.rework = { rejectedTree: output.treeOid, feedback: [...latest.values()] };
    for (const task of [fix, ...checks]) {
      delete work.outputs![task.id]; delete task.handoff; task.evidenceIds = [];
    }
    for (const check of checks) {
      check.status = 'pending';
      delete check.ownerSessionId; delete check.route; delete check.runId;
    }
    rejected.push(fix);
  }
  return rejected;
}

/** Score only the closure of recorded findings, never subjective quality
 * or a model's self-rating. Evidence must belong to this exact recheck. */
export function reviewQuality(work: Work) {
  const reviews = work.tasks.filter(item => item.reviewFor && !item.recheckOf);
  if (!reviews.length) return;
  const findings = reviews.flatMap(review => {
    const verdict = review.handoff?.review;
    if (review.status !== 'verified' || verdict?.verdict !== 'changes_requested') return [];
    const fix = work.tasks.find(item => item.integrationFor === review.reviewFor);
    const check = work.tasks.find(item => item.recheckOf === review.id && item.reviewFor === fix?.id);
    const output = check && work.outputs?.[check.id];
    const currentProof = (id: string) => {
      if (!output || !check?.runId || check.status !== 'verified' || check.handoff?.review?.verdict !== 'pass'
        || fix?.status !== 'verified' || output.treeOid !== work.outputs?.[fix.id]?.treeOid) return;
      const proof = work.evidence.find(item => item.revision === work.revision && item.taskId === check.id
        && item.runId === check.runId && item.id === `${check.runId}_${id}` && item.passed && item.kind === 'file'
        && item.treeOid === output.treeOid && item.manifestDigest === output.manifestDigest);
      return proof && work.artifacts.some(file => file.revision === work.revision && file.taskId === check.id
        && check.handoff?.artifactIds.includes(file.id) && file.bytes > 0 && file.path === proof.path && file.sha256 === proof.sha256) ? proof : undefined;
    };
    const targets = check ? recheckTargets(work, check) : verdict.findings.map((text, index) => ({ id: `finding_${index + 1}`, text }));
    return targets.map(target => {
      const proof = currentProof(target.id);
      const status = proof ? 'confirmed' : check?.status === 'stalled' ? 'incomplete' : fix?.status === 'verified' ? check ? 'checking' : 'unconfirmed'
        : fix?.rework && fix.status === 'stalled' ? 'rejected' : 'open';
      return { ...target, moduleId: review.reviewFor, reviewId: review.id, reviewer: review.harness,
        fixId: fix?.id, checkId: check?.id, status, ...(proof ? { evidenceId: proof.id, path: proof.path } : {}) };
    });
  });
  const confirmed = findings.filter(item => item.status === 'confirmed').length;
  return { required: !!work.preferences.recheckFixes, findings, confirmed, reviews: reviews.length,
    reviewed: reviews.filter(item => item.status === 'verified' && item.handoff?.review).length,
    score: work.preferences.recheckFixes && findings.length ? Math.floor(100 * confirmed / findings.length) : null };
}
