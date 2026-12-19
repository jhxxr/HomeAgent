/** Browser-safe boundary for the persisted work contract. No session status becomes work progress. */
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
export const workText = value => typeof value === 'string' ? value : '';
const positive = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const statuses = ['accepted', 'running', 'blocked', 'stalled', 'budget_exhausted', 'completed'];
const mediaTypes = ['text/plain', 'text/markdown', 'text/html', 'application/json', 'image/png', 'image/jpeg', 'image/webp'];
const harnessNames = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi' };
const thinkingNames = { off: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };
const modelIdPattern = /^[\w./:@-]{1,128}$/;
export const workTime = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8640000000000000 ? value : 0;

function readWork(value, detail = false) {
  const work = object(value);
  if (!uuid(work.id) || !workText(work.scopeKey) || !workText(work.title) || !workText(work.goal) || !positive(work.revision) || !statuses.includes(work.status)) throw new Error('工作记录格式不完整，请检查服务版本后重新读取。');
  if (detail && (typeof work.plan !== 'string' || ['acceptanceConditions', 'tasks', 'artifacts', 'evidence', 'decisions', 'revisions', 'history', 'constraints'].some(key => !Array.isArray(work[key])))) throw new Error('工作详情缺少方案、成果或验证记录，请重新读取。');
  return {
    ...work,
    acceptanceConditions: array(work.acceptanceConditions).filter(item => workText(item?.id) && workText(item?.text)),
    tasks: array(work.tasks).filter(item => workText(item?.id) && workText(item?.title)),
    artifacts: array(work.artifacts).filter(item => uuid(item?.id) && item.workId === work.id && positive(item.revision) && item.revision <= work.revision && mediaTypes.includes(item.mediaType) && item.published === true),
    evidence: array(work.evidence).filter(item => workText(item?.id) && positive(item.revision) && typeof item.passed === 'boolean'),
    decisions: array(work.decisions).filter(item => uuid(item?.id) && positive(item.revision) && workText(item.question)),
    revisions: array(work.revisions).filter(item => positive(item?.number) && typeof item.request === 'string'),
    history: array(work.history).filter(item => workText(item?.id) && typeof item.text === 'string'),
    constraints: array(work.constraints).filter(item => typeof item === 'string'),
  };
}

export function workspaceList(response, scopeKey = '') {
  const data = object(response);
  if (!Array.isArray(data.works) || !Array.isArray(data.scopes) || typeof data.enabled !== 'boolean' || typeof data.configured !== 'boolean') throw new Error('无法读取工作列表与授权项目，请检查服务版本。');
  const scopes = data.scopes.filter(item => workText(item?.scopeKey) && workText(item?.deviceId) && workText(item?.projectId));
  const allowed = new Set(scopes.map(item => item.scopeKey));
  return { works: data.works.map(item => readWork(item)).filter(item => allowed.has(item.scopeKey) && (!scopeKey || item.scopeKey === scopeKey)), scopes, enabled: data.enabled, configured: data.configured, localCli: data.localCli === true };
}

export function workspaceDetail(response, expected = {}) {
  const data = object(response), work = readWork(data.work, true);
  if (expected.id && expected.id !== work.id || expected.scopeKey && expected.scopeKey !== work.scopeKey) throw new Error('返回的工作与所选项目不一致，请重新读取。');
  const revisionPlans = array(data.revisionPlans).filter(item => positive(item?.revision) && item.revision <= work.revision && object(item.plan).id === work.id && typeof item.plan.plan === 'string').map(item => ({
    revision: item.revision, plan: { goal: workText(item.plan.goal), plan: item.plan.plan, constraints: array(item.plan.constraints).filter(value => typeof value === 'string'), acceptanceConditions: array(item.plan.acceptanceConditions).filter(condition => typeof condition?.text === 'string'),
      generatedPlan: item.plan.generatedPlan && { summary: workText(item.plan.generatedPlan.summary), modules: array(item.plan.generatedPlan.modules).filter(module => workText(module?.title)) } },
  }));
  const lessons = data.projectLessons;
  const projectLessons = lessons && Array.isArray(lessons.entries) && Array.isArray(lessons.eligible) ? {
    enabled: lessons.enabled === true, eligible: lessons.eligible.filter(id => work.acceptanceConditions.some(item => item.id === id)),
    entries: lessons.entries.filter(item => uuid(item?.id) && uuid(item.sourceId) && positive(item.revision) && workText(item.note)
      && workText(item.sourceTitle) && workText(item.conditionId) && ['project', 'repair', 'environment'].includes(item.kind) && workTime(item.expiresAt)).slice(0, 32),
  } : undefined;
  return { work, runs: array(data.runs), observedAt: workTime(data.observedAt), approvals: array(data.approvals).filter(item => uuid(item?.id) && item.scopeKey === work.scopeKey), revisionPlans, projectLessons };
}

const counter = n => Number.isSafeInteger(n) && n >= 0;
const priorities = { high: '优先', normal: '标准', background: '后台' };
export function workspaceQueue(work) {
  const queue = work?.queue;
  if (!queue || work.status === 'completed' || !Object.hasOwn(priorities, queue.priority) || !counter(queue.version)) return;
  const capacity = object(queue.capacity), position = positive(queue.position) && queue.position <= queue.waiting ? queue.position : 0;
  const slot = queue.running ? '正在执行' : position ? `项目排队第 ${position} 位` : '暂无待执行模块';
  const reasons = { server: '服务端已满', device: '设备已满', hourly: '本小时额度已用完', unavailable: '等待设备或项目就绪' };
  const reason = position && Object.hasOwn(reasons, capacity.reason) ? reasons[capacity.reason] : position && queue.busy ? '等待当前批次完成' : '';
  const details = [];
  if (counter(queue.waiting)) details.push(`本项目排队 ${queue.waiting} 项`);
  for (const [name, used, limit] of [['设备并发', capacity.deviceUsed, capacity.deviceLimit],
    ['服务端并发', capacity.used, capacity.limit], ['本小时执行', capacity.hourlyUsed, capacity.hourlyLimit]]) {
    if (counter(used) && positive(limit)) details.push(`${name} ${used}/${limit}`);
  }
  if (reason && capacity.reason === 'hourly' && workTime(capacity.resetsAt)) {
    details.push(`额度重置 ${new Date(capacity.resetsAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  }
  return { priority: queue.priority, version: queue.version, position, label: [priorities[queue.priority], slot, reason].filter(Boolean).join(' · '),
    details: details.join(' · ') };
}
function runMetrics(metrics) {
  if (metrics?.kind === 'runner') return { kind: 'runner' };
  if (metrics?.kind !== 'adapter' || !counter(metrics.adapterMs) || metrics.adapterMs > 86400000
    || !counter(metrics.promptBytes) || metrics.promptBytes > 131072) return;
  const { inputTokens, outputTokens } = object(metrics.usage);
  const known = counter(inputTokens) && counter(outputTokens) && counter(inputTokens + outputTokens);
  return { kind: 'adapter', adapterMs: metrics.adapterMs, promptBytes: metrics.promptBytes,
    usage: known ? { inputTokens, outputTokens } : undefined };
}

/** Executions, not model sessions, are the unit of time. Retries can share
 * a session and cold verification resumes do not call an engine at all. */
export function workspaceCollaboration({ work, runs, observedAt }) {
  const tasks = new Map(work.tasks.map(task => [task.id, task]));
  // The planner is replaced by its graph after a successful planning run.
  if (work.planning?.runId && !tasks.has('__plan')) {
    tasks.set('__plan', { id: '__plan', title: '只读规划', kind: 'planning', status: 'verified' });
  }
  const seen = new Set(), byTask = new Map(), engines = new Map(), edges = [];
  let start = Infinity, end = 0, runnerOnly = 0, unmeasured = 0;
  for (const run of array(runs)) {
    if (!run || run.workId !== work.id || run.revision !== work.revision || !uuid(run.eventId) || seen.has(run.eventId)
      || !tasks.has(run.taskId) || tasks.get(run.taskId).status === 'reused' || !['running', 'finished'].includes(run.status)) continue;
    const from = workTime(run.startedAt), running = run.status === 'running';
    const to = workTime(running ? observedAt : run.finishedAt);
    if (!from || !running && (!to || to < from)) continue;
    seen.add(run.eventId);
    const engine = Object.hasOwn(harnessNames, run.route?.harness) ? harnessNames[run.route.harness] : undefined;
    const metrics = runMetrics(run.metrics);
    const attempts = byTask.get(run.taskId) ?? [];
    attempts.push({ from, to: to >= from ? to : undefined, running, engine, metrics, route: run.route, outcome: run.outcome,
      verified: run.verified, reviewVerdict: run.reviewVerdict, failure: workText(run.diagnosis?.title), requiresInspection: run.diagnosis?.requiresInspection === true,
      failover: workspaceFailoverLabel(run.failover) });
    byTask.set(run.taskId, attempts);
    if (to >= from) {
      start = Math.min(start, from); end = Math.max(end, to);
      if (to > from) edges.push([from, 1], [to, -1]);
    }
    if (metrics?.kind === 'runner') { runnerOnly++; continue; }
    if (running) continue;
    if (!engine || !metrics) { unmeasured++; continue; }
    const group = engines.get(engine) ?? { engine, turns: 0, adapterMs: 0, reported: 0, inputTokens: 0, outputTokens: 0 };
    group.turns++; group.adapterMs += metrics.adapterMs;
    if (metrics.usage) {
      group.reported++;
      group.inputTokens += metrics.usage.inputTokens;
      group.outputTokens += metrics.usage.outputTokens;
    }
    engines.set(engine, group);
  }
  // Half-open intervals: a run ending at another's start is not parallel.
  let peak = 0, concurrent = 0;
  for (const [, delta] of edges.sort(([a, first], [b, second]) => a - b || first - second)) {
    concurrent += delta; peak = Math.max(peak, concurrent);
  }
  const questions = work.decisions.filter(item => item.revision === work.revision && !item.answer);
  const rows = [...tasks.values()].map(task => {
    const attempts = (byTask.get(task.id) ?? []).sort((a, b) => a.from - b.from);
    const dependencies = array(task.executionDependencies ?? task.dependsOn);
    const names = ids => ids.map(id => tasks.get(id)?.title ?? id);
    const waiting = dependencies.filter(id => !['verified', 'reused'].includes(tasks.get(id)?.status));
    const question = questions.find(item => array(item.taskIds).includes(task.id));
    const running = task.status === 'running' || attempts.some(attempt => attempt.running);
    const reasons = [];
    if (question) reasons.push(question.acceptance ? '等待操作者验收' : `待决定：${question.question}`);
    if (waiting.length && task.status === 'pending') reasons.push(`等待：${names(waiting).join('、')}`);
    if (task.status === 'stalled') reasons.push(...workspaceFailureNotes(task));
    else if (task.status === 'blocked') {
      if (task.lastFailure) reasons.push(task.lastFailure);
      if (task.resumeCondition && !question) reasons.push(task.resumeCondition === 'Resolve the pending tool approval' ? '等待工具审批' : task.resumeCondition);
    }
    if (work.status === 'budget_exhausted' && !['verified', 'reused'].includes(task.status)) {
      reasons.push(work.runBudget?.spare < 0 ? '剩余额度不足以完成交付' : '执行额度已用完');
    }
    return {
      id: task.id, title: task.title, status: task.status, running, attempts, reasons,
      dependencies: names(dependencies), verdict: task.handoff?.review?.verdict,
      engine: attempts.at(-1)?.engine ?? (Object.hasOwn(harnessNames, task.route?.harness) ? harnessNames[task.route.harness] : undefined),
    };
  }).sort((a, b) => (a.attempts[0]?.from ?? Infinity) - (b.attempts[0]?.from ?? Infinity));
  const active = rows.filter(item => item.running).length;
  return {
    rows, engines: [...engines.values()].sort((a, b) => b.adapterMs - a.adapterMs || a.engine.localeCompare(b.engine)),
    active, peak: Math.max(peak, active), runnerOnly, unmeasured, start: end ? start : 0, span: end ? end - start : 0,
  };
}

export function workspaceReceipt(response, expected = {}) {
  const work = readWork(object(response).work, true);
  if (expected.id && expected.id !== work.id || expected.scopeKey && expected.scopeKey !== work.scopeKey) throw new Error('提交回执与当前工作不一致。请先刷新核对，草稿已保留。');
  return work;
}

export function workScopeLabel(scope, devices = []) {
  if (!scope) return '';
  const device = devices.find(item => item.id === scope.deviceId);
  const project = array(device?.projects).find(item => item.id === scope.projectId);
  return `${workText(device?.name) || scope.deviceId} / ${workText(project?.name) || scope.projectId}`;
}

/** Final evidence must match the published delivery tree as well as the current requirement. */
export function workEvidenceMatches(condition, evidence) {
  const expectedKind = condition.verification === 'artifact' ? 'file' : 'command';
  return evidence.passed === true && evidence.kind === expectedKind && (expectedKind === 'command'
    ? evidence.command?.exitCode === 0 && (!condition.command || evidence.command.executable === condition.command.executable && JSON.stringify(array(evidence.command.args)) === JSON.stringify(array(condition.command.args)))
    : !condition.artifactPath || evidence.path === condition.artifactPath);
}
/** A reviewer vote is not a delivery receipt. Only show a confirmed issue
 * with a matching file record on this correction's current tree. */
export function workspaceReviewQuality(work) {
  const report = work?.reviewQuality;
  if (!report || !Array.isArray(report.findings) || !positive(report.reviews) || !counter(report.reviewed)) return;
  const tasks = new Map(array(work.tasks).map(task => [task.id, task]));
  const required = report.required === true && work.preferences?.recheckFixes === true;
  const findings = report.findings.flatMap(item => {
    const author = tasks.get(item?.moduleId), reviewer = tasks.get(item?.reviewId);
    if (!author || !reviewer || reviewer.reviewFor !== author.id || !workText(item.text) || !workText(item.id)) return [];
    const fix = tasks.get(item.fixId), check = tasks.get(item.checkId), output = work.outputs?.[item.checkId];
    const proof = required && item.status === 'confirmed' && fix?.integrationFor === author.id && fix.status === 'verified'
      && check?.reviewFor === fix.id && check.recheckOf === reviewer.id && check.status === 'verified'
      && check.handoff?.review?.verdict === 'pass' && output?.treeOid && output.treeOid === work.outputs?.[fix.id]?.treeOid
      && array(work.evidence).find(entry => entry.id === item.evidenceId && entry.id === `${entry.runId}_${item.id}`
        && entry.taskId === check.id && entry.revision === work.revision && entry.kind === 'file' && entry.passed
        && entry.path === item.path && entry.treeOid === output.treeOid && entry.manifestDigest === output.manifestDigest);
    const status = proof ? '已复验通过' : item.status === 'rejected' ? '复验退回' : item.status === 'unconfirmed' ? '已修复，未独立复验'
      : item.status === 'incomplete' || item.status === 'confirmed' ? '复验证据待核对' : item.status === 'checking' ? '等待复验' : '等待修复';
    return [{ title: author.title, text: item.text, reviewer: harnessNames[reviewer.harness] || '复核会话', status,
      proof: proof ? { path: proof.path, summary: workText(proof.summary) } : undefined }];
  });
  const confirmed = findings.filter(item => item.proof).length, total = findings.length;
  if (total !== report.findings.length) return;
  const score = required && total ? Math.floor(confirmed * 100 / total) : null;
  const title = !total ? report.reviewed === report.reviews ? '初审通过 · 无阻断问题' : `初审进度 · ${report.reviewed} / ${report.reviews}`
    : required ? `阻断项复验通过率 · ${confirmed} / ${total}（${score}%）` : `复核提出 ${total} 项阻断问题 · 未开启复验`;
  return { title, findings, required };
}

export function workConditions(work, revision = work?.revision) {
  const tasks = new Set(array(work?.tasks).map(task => task.id)), delivery = work?.delivery, published = work?.published;
  const finalTree = delivery && typeof published?.treeOid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(published.treeOid) && typeof published.manifestDigest === 'string' && /^[a-f0-9]{64}$/.test(published.manifestDigest) && delivery.treeOid === published.treeOid && delivery.manifestDigest === published.manifestDigest;
  return array(work?.acceptanceConditions).map(condition => {
    const evidence = array(work?.evidence).filter(item => item.revision === revision && tasks.has(item.taskId) && array(item.conditionIds).includes(condition.id));
    const finalEvidence = evidence.filter(item => finalTree && item.taskId === delivery.taskId && item.treeOid === published.treeOid && item.manifestDigest === published.manifestDigest && (!delivery.runId || item.runId === delivery.runId));
    // Previously published records did not have a delivery run ID. Do not rewrite their history.
    const needsConfirmation = !!delivery?.runId && !(condition.verification === 'artifact' ? condition.artifactPath : condition.command);
    const confirmed = needsConfirmation && array(work.decisions).some(item => item.revision === revision && item.source === 'operator' && item.answer === '确认通过'
      && item.acceptance?.runId === delivery.runId && item.acceptance.treeOid === published?.treeOid && item.acceptance.manifestDigest === published?.manifestDigest && array(item.acceptance.conditionIds).includes(condition.id));
    const passed = (!needsConfirmation || confirmed) && finalEvidence.some(item => workEvidenceMatches(condition, item));
    return { ...condition, evidence, finalEvidence, confirmed, state: passed ? 'passed' : finalEvidence.some(item => item.passed === false) ? 'failed' : 'pending' };
  });
}

export function pendingWorkDecisions(work) {
  const tasks = array(work?.tasks), known = new Set(tasks.map(task => task.id));
  const affected = decision => {
    const ids = new Set(array(decision.taskIds).filter(id => known.has(id)));
    if (!ids.size) return 0;
    let prior;
    do { prior = ids.size; for (const task of tasks) if (array(task.executionDependencies ?? task.dependsOn).some(id => ids.has(id))) ids.add(task.id); } while (prior !== ids.size);
    return ids.size;
  };
  return array(work?.decisions).filter(item => item.revision === work.revision && !workText(item.answer).trim()).sort((a, b) => affected(b) - affected(a));
}

export function workArtifacts(work) {
  return array(work?.artifacts).filter(item => item.published === true).slice().sort((a, b) => b.revision - a.revision || workTime(b.createdAt) - workTime(a.createdAt));
}

export function workState(work) {
  if (!work) return { label: '等待记录', tone: 'muted', description: '正在读取已保存的工作。', complete: false };
  const conditions = workConditions(work), tasks = array(work.tasks), artifacts = workArtifacts(work);
  const reuse = work.incremental, pinned = reuse && reuse.revision === work.revision - 1 && !!reuse.commitOid && !!reuse.treeOid
    && work.base?.manifest?.base?.commitOid === reuse.commitOid && work.base?.treeOid === reuse.treeOid;
  const settled = tasks.every(task => task.status === 'verified' || task.status === 'reused' && pinned && array(reuse.reusedTaskIds).includes(task.id));
  const verified = !!work.delivery && !!work.published?.treeOid && work.delivery.treeOid === work.published.treeOid && work.delivery.manifestDigest === work.published.manifestDigest && conditions.length > 0 && conditions.every(condition => condition.state === 'passed') && tasks.length > 0 && settled && tasks.some(task => task.id === work.delivery.taskId && task.status === 'verified') && artifacts.some(item => item.revision === work.revision && item.taskId === work.delivery.taskId && item.bytes > 0) && pendingWorkDecisions(work).length === 0;
  if (work.status === 'completed' && verified) return { label: '本轮已验证完成', tone: 'success', description: '当前版本的全部完成条件均已在最终成果上核对，成果可查看。', complete: true };
  if (work.status === 'completed') return { label: '等待核对验证记录', tone: 'attention', description: '服务报告本轮完成，但当前记录不足以核对全部条件。请重新读取。', complete: false };
  const states = {
    accepted: ['方案已接收', 'muted', '目标与方案已保存，等待本地执行。'],
    running: ['正在推进', 'working', tasks.some(task => task.status === 'running') ? `${tasks.filter(task => task.status === 'running').map(task => task.title).join('、')}正在执行，已交回的成果仍可查看。` : '执行要求已保存，等待下一次本地执行记录。'],
    blocked: ['有待确认事项', 'attention', '查看对应位置的待确认事项；已交回的部分仍然保留。'],
    stalled: ['等待新的线索', 'attention', '相应部分已暂停。保存新的证据或具体修复思路后可以继续。'],
    budget_exhausted: [work.runBudget?.spare < 0 ? '剩余额度不足以完成交付' : '本轮执行额度已用完', 'attention', '已停止新执行，现有成果与验证记录已保留。'],
  };
  const [label, tone, description] = states[work.status] ?? ['状态未识别', 'muted', '请重新读取工作记录。'];
  return { label, tone, description, complete: false };
}

export function workspaceGroups(works = [], query = '') {
  const search = workText(query).trim().toLocaleLowerCase('zh-CN');
  return works.filter(work => !search || [work.title, work.goal, work.scopeKey].some(value => workText(value).toLocaleLowerCase('zh-CN').includes(search)))
    .slice().sort((a, b) => Number(pendingWorkDecisions(b).length > 0) - Number(pendingWorkDecisions(a).length > 0) || workTime(b.updatedAt) - workTime(a.updatedAt));
}

export function workspaceWorkIdFromSearch(search = '') {
  const values = new URLSearchParams(workText(search)).getAll('work');
  return values.length === 1 && uuid(values[0]) ? values[0] : '';
}

export function artifactContentUrl(workId, artifactId) {
  if (!uuid(workId) || !uuid(artifactId)) throw new Error('成果标识无效。');
  return `/api/workspaces/${encodeURIComponent(workId)}/artifacts/${encodeURIComponent(artifactId)}/content`;
}

export function artifactSelectionLocation(selection, dimensions) {
  const values = [selection?.x, selection?.y, selection?.width ?? 0, selection?.height ?? 0, dimensions?.width, dimensions?.height];
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value)) || dimensions.width <= 0 || dimensions.height <= 0) throw new Error('预览尺寸尚未就绪，请先打开成果，或手动填写修改位置。');
  const clamp = value => Math.max(0, Math.min(1, value));
  const x = clamp(selection.x), y = clamp(selection.y);
  const width = Math.min(clamp(selection.width ?? 0), 1 - x), height = Math.min(clamp(selection.height ?? 0), 1 - y);
  const region = width > 0 && height > 0 ? `区域左上角 x=${x.toFixed(4)}, y=${y.toFixed(4)}；宽=${width.toFixed(4)}, 高=${height.toFixed(4)}` : `位置 x=${x.toFixed(4)}, y=${y.toFixed(4)}`;
  return `当前可见预览区域：${region}（以左上角为原点，坐标范围 0–1）；预览尺寸 ${Math.round(dimensions.width)} × ${Math.round(dimensions.height)} px。`;
}

function inputText(value, max, label, optional = false) {
  const result = workText(value).trim();
  if ((!optional && !result) || result.length > max || result.includes('\0')) throw new Error(`${label}${optional ? '' : '不能为空，且'}最多 ${max} 字，不能包含空字符。`);
  return result;
}
function lines(value, label) {
  const result = inputText(value, 8000, label, true).split(/\r\n|\r|\n/).map(item => item.trim()).filter(Boolean);
  if (result.length > 64 || result.some(item => item.length > 2000)) throw new Error(`${label}最多 64 项，每项不超过 2000 字。`);
  return result;
}

/** Only the exact project's current report can supply selectable engines and models. */
export function workspaceExecutionChoices({ scopeKey, scopeEngines, preference } = {}) {
  const report = array(scopeEngines).find(item => item?.scopeKey === scopeKey), saved = object(preference);
  const engines = Object.entries(harnessNames).filter(([id]) => array(report?.harnesses).includes(id)).map(([id, label]) => ({ id, label }));
  const preferredHarness = engines.some(item => item.id === saved.preferredHarness) ? saved.preferredHarness : '';
  const seen = new Set(), catalog = array(report?.models).filter(item => {
    if (!preferredHarness || item?.harness !== preferredHarness || typeof item.id !== 'string' || !modelIdPattern.test(item.id) || preferredHarness === 'codex' && item.id !== 'default' || seen.has(item.id)) return false;
    seen.add(item.id); return true;
  });
  const models = catalog.filter(item => item.id !== 'default').map(item => ({ id: item.id, label: workText(item.label) || item.id }));
  const model = models.some(item => item.id === saved.model) ? saved.model : '';
  const metadata = catalog.find(item => item.id === (model || 'default'));
  // The other CLI adapters currently ignore thinking overrides.
  const thinkingLevels = preferredHarness === 'pi' ? Object.entries(thinkingNames).filter(([id]) => array(metadata?.thinking).includes(id)).map(([id, label]) => ({ id, label })) : [];
  const thinking = thinkingLevels.some(item => item.id === saved.thinking) ? saved.thinking : '';
  const defaultHarness = engines.find(item => item.id === report?.defaultHarness);
  const reviewers = engines.filter(engine => array(report?.reviewHarnesses).includes(engine.id));
  const adaptive = !preferredHarness && saved.routing === 'adaptive';
  return { engines, reviewers, planningAvailable: report?.planningAvailable === true && engines.length > 0,
    directDeliveryAvailable: report?.directDeliveryAvailable === true && engines.length > 0,
    failoverAvailable: report?.failoverAvailable === true && engines.length >= 2,
    models, thinkingLevels, preference: { preferredHarness, model, thinking, ...(adaptive ? { routing: 'adaptive' } : {}),
      ...(adaptive && saved.failover === true ? { failover: true } : {}) }, defaultLabel: defaultHarness ? `项目默认（${defaultHarness.label}）` : '项目默认' };
}

export function workspaceFailoverLabel(record) {
  if (!record || !Object.hasOwn(harnessNames, record.from) || !Object.hasOwn(harnessNames, record.to)
    || record.from === record.to || !['not_started', 'unchanged_plan'].includes(record.safety)) return '';
  const basis = record.safety === 'not_started' ? '原引擎未启动' : '已核实只读规划未改变文件树';
  return `${harnessNames[record.from]} → ${harnessNames[record.to]} · ${basis}，已安排一次新会话。`;
}

/** Changing execution choices must retain automation, budgets and module engine allowances. */
export function workspaceExecutionPreferences(values, existing = {}) {
  const selection = object(values), preferredHarness = workText(selection.preferredHarness), model = workText(selection.model), thinking = workText(selection.thinking);
  if (selection.preferredHarness !== undefined && typeof selection.preferredHarness !== 'string' || preferredHarness && !Object.hasOwn(harnessNames, preferredHarness)) throw new Error('请选择当前项目已上报的引擎。');
  if (selection.model !== undefined && typeof selection.model !== 'string' || model && (!preferredHarness || !modelIdPattern.test(model))) throw new Error('请先选择引擎，再选择有效的模型。');
  if (selection.thinking !== undefined && typeof selection.thinking !== 'string' || thinking && (preferredHarness !== 'pi' || !Object.hasOwn(thinkingNames, thinking))) throw new Error('请选择当前模型支持的思考等级。');
  const result = { ...object(existing) };
  delete result.preferredHarness; delete result.model; delete result.thinking; delete result.routing; delete result.failover;
  if (selection.routing === 'adaptive' && !preferredHarness) result.routing = 'adaptive';
  if (selection.failover === true) {
    if (!result.routing || result.allowedHarnesses && new Set(result.allowedHarnesses).size < 2) throw new Error('故障切换需要自动选择引擎，且至少有两个获准引擎。');
    result.failover = true;
  }
  if (preferredHarness) {
    result.preferredHarness = preferredHarness;
    if (Array.isArray(result.allowedHarnesses) && !result.allowedHarnesses.includes(preferredHarness)) result.allowedHarnesses = [...result.allowedHarnesses, preferredHarness];
  }
  if (model && model !== 'default') result.model = model;
  if (thinking) result.thinking = thinking;
  return result;
}

export function workspaceExecutionSummary(preference) {
  const saved = object(preference);
  return `引擎：${Object.hasOwn(harnessNames, workText(saved.preferredHarness)) ? harnessNames[saved.preferredHarness] : saved.routing === 'adaptive' ? '按任务自动选择' : '项目默认'}；模型：${workText(saved.model) || 'CLI 默认'}；思考等级：${Object.hasOwn(thinkingNames, workText(saved.thinking)) ? thinkingNames[saved.thinking] : '默认'}${saved.failover ? '；允许安全故障切换' : ''}`;
}

export function workspacePreferencesRevisionInput(values, work) {
  if (!positive(work?.revision)) throw new Error('请先读取当前要求版本。');
  const preferences = workspaceExecutionPreferences(values, work.preferences);
  return { expectedRevision: work.revision, preferencesOnly: { expectedVersion: work.preferencesVersion ?? 0 }, request: `调整执行偏好。${workspaceExecutionSummary(preferences)}。`, preferences };
}

function acceptanceCondition(id, text, checks) {
  const check = array(checks).find(item => item.text === text);
  if (!check || check.mode === 'manual') return { id, text, verification: 'command' };
  if (check.mode === 'artifact') {
    const artifactPath = inputText(check.path, 512, '成果路径');
    if (/[\\\0<>:"|?*]/.test(artifactPath) || artifactPath.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part))) throw new Error('请填写工作目录内的相对文件路径，例如 reports/result.html。');
    return { id, text, verification: 'artifact', artifactPath };
  }
  if (check.mode !== 'command') throw new Error('请选择有效的验收方式。');
  const executable = inputText(check.executable, 4096, '命令或别名');
  let args;
  try { args = JSON.parse(workText(check.args).trim() || '[]'); } catch { /* Invalid JSON and argument types share the same error. */ }
  if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) throw new Error('参数须为 JSON 字符串数组，例如 ["run","test"]。没有参数时请留空。');
  return { id, text, verification: 'command', command: { executable, args } };
}

/** Browser creation always has one writer or a planner with at least one writer. */
export function workspaceStartBudget(values) {
  const steps = values.directDelivery ? ['实施并验收'] : [
    ...(values.autoPlan ? ['只读规划'] : []), '实施', ...(values.reviewHarness ? ['指定复核'] : []), '最终验收',
  ];
  const raw = String(values.maxRuns ?? '').trim();
  const limit = raw === '' ? 12 : /^(?:[1-9]\d?|100)$/.test(raw) ? Number(raw) : undefined;
  const error = !limit ? '执行总额度须为 1 至 100 的整数。' : limit < steps.length ? `当前方案至少需要 ${steps.length} 次执行，请增加总额度。` : '';
  return { limit, steps, error, explicit: !!raw };
}

export function workspaceIncreaseInput(value, work) {
  const maxRuns = Number(value), expectedMaxRuns = work.preferences.maxRuns, expectedRuns = work.usage.runs;
  const minimum = Math.max(expectedMaxRuns + 1, expectedRuns + work.runBudget.required);
  if (!['budget_exhausted', 'completed'].includes(work.status) || !positive(minimum) ||
    !/^(?:[1-9]\d?|100)$/.test(String(value)) || maxRuns < minimum) {
    throw new Error(`请填写 ${minimum} 至 100 之间的执行总次数。`);
  }
  return { expectedRevision: work.revision, expectedMaxRuns, expectedRuns, maxRuns };
}

export function workspaceCreateInput(values) {
  const scopeKey = inputText(values.scopeKey, 180, '设备与项目');
  const goal = inputText(values.goal, 8000, '交付目标');
  const plan = inputText(values.plan, 16000, '已定方案', true) || goal;
  const conditions = lines(values.acceptanceCriteria, '完成条件');
  const autoPlan = values.autoPlan === true;
  if (!conditions.length && !autoPlan) throw new Error('请至少填写一项可核对的完成条件。');
  const acceptanceConditions = [...new Set(conditions)].map((text, index) => acceptanceCondition(`condition_${index + 1}`, text, values.checks));
  if (values.useProjectLessons === true && !acceptanceConditions.some(item => item.command || item.artifactPath)) {
    throw new Error('引用项目经验需要至少一项指定文件或准确命令的验收条件。');
  }
  const reviewHarness = workText(values.reviewHarness);
  if (reviewHarness && !Object.hasOwn(harnessNames, reviewHarness)) throw new Error('请选择当前项目已上报的复核引擎。');
  const execution = workspaceExecutionPreferences(values.execution);
  if (values.recheckFixes === true) {
    if (!reviewHarness) throw new Error('修复后复验需要指定独立复核引擎。');
    execution.recheckFixes = true;
  }
  const direct = values.directDelivery === true;
  const target = acceptanceConditions.find(item => item.artifactPath)?.artifactPath;
  if (direct && (autoPlan || reviewHarness || execution.routing || !target || acceptanceConditions.some(item => !item.command && item.artifactPath !== target))) {
    throw new Error('直接交付只适用于一个指定的非空文件，其他条件须指定准确命令。请关闭自动分工、独立复核和自动选引擎，或取消直接交付。');
  }
  if (execution.routing) {
    const pool = [...new Set(array(values.routingHarnesses).filter(id => Object.hasOwn(harnessNames, id)))];
    if (pool.length < 2 || reviewHarness && !pool.includes(reviewHarness)) throw new Error('自动选择引擎需要至少两个当前可用的引擎，且须包含指定的复核引擎。');
    execution.allowedHarnesses = pool;
  }
  const budget = workspaceStartBudget(values);
  if (budget.error) throw new Error(budget.error);
  if (values.priority !== undefined && !Object.hasOwn(priorities, values.priority)) throw new Error('请选择有效的排队优先级。');
  if (budget.explicit) execution.maxRuns = budget.limit;
  if (values.economy === true) execution.economy = true;
  return {
    scopeKey, title: Array.from(goal.split(/\r\n|\r|\n/)[0]).slice(0, 90).join(''), goal, plan,
    ...(values.priority && values.priority !== 'normal' ? { priority: values.priority } : {}),
    constraints: lines(values.constraints, '约束'), ...(acceptanceConditions.length ? { acceptanceConditions } : {}),
    preferences: { ...execution, automation: { allowFileWrites: values.allowFileWrites === true, allowDeclaredChecks: values.allowDeclaredChecks === true } },
    ...(direct ? { directDelivery: true } : {}),
    ...(values.useProjectLessons === true ? { useProjectLessons: true } : {}),
    ...(autoPlan ? { planning: reviewHarness ? { reviewHarness } : {} } : {
      tasks: [{ id: 'delivery', title: '完成目标并交回成果与验证记录', instructions: goal, kind: 'implementation', dependsOn: [], conditionIds: acceptanceConditions.map(condition => condition.id), ...(direct ? { writePaths: [target] } : {}), ...(reviewHarness ? { reviewHarness } : {}) }],
    }),
  };
}

export function workspaceRevisionInput(values, work) {
  if (!positive(values.expectedRevision ?? work?.revision)) throw new Error('请先读取当前要求版本。');
  const request = inputText(values.text, 8000, '修改要求');
  const location = inputText(values.location, 2000, '修改位置', true);
  const artifactId = workText(values.artifactId);
  if (artifactId && !array(work?.artifacts).some(artifact => artifact.id === artifactId)) throw new Error('选中的成果已不属于此工作，请重新选择。');
  const extra = lines(values.acceptanceCriteria, '补充完成条件');
  const existing = array(work.acceptanceConditions), used = new Set(existing.map(item => item.id));
  const added = extra.filter((text, index) => !existing.some(item => item.text === text) && extra.indexOf(text) === index).map((text, index) => {
    let id = `revision_${work.revision + 1}_${index + 1}`;
    while (used.has(id)) id += '_';
    used.add(id); return acceptanceCondition(id, text, values.checks);
  });
  if (existing.length + added.length > 64) throw new Error('此工作最多保存 64 项完成条件。');
  const affected = array(values.affectedTaskIds);
  if (affected.length && (values.targetRevision !== work.revision || affected.some(id => !array(work.incrementalCandidates).includes(id)))) throw new Error('原模块或要求版本已变化，请清除选择并重新核对修改范围。');
  if (affected.length && added.length) throw new Error('补充完成条件需要重新安排工作，请先清除指定模块。');
  let tasks;
  if (added.length && !work.planning) {
    const current = array(work.tasks).filter(task => !['delivery', 'repair'].includes(task.kind) && !task.id.startsWith('__') && !task.id.startsWith('peer_') && !task.id.startsWith('integrate_'));
    if (!current.length) throw new Error('当前方案缺少执行模块，请先重新读取。');
    const target = current.findLast(item => item.kind === 'verification') ?? current.at(-1);
    tasks = current.map(task => ({ id: task.id, title: task.title, instructions: task.instructions, kind: task.kind, dependsOn: array(task.dependsOn), conditionIds: [...array(task.conditionIds), ...(task.id === target.id ? added.map(item => item.id) : [])], ...(task.writePaths ? { writePaths: task.writePaths } : {}), ...(task.harness ? { harness: task.harness } : {}), ...(task.reviewHarness ? { reviewHarness: task.reviewHarness } : {}) }));
  }
  return {
    expectedRevision: values.expectedRevision ?? work.revision, request,
    ...(affected.length ? { affectedTaskIds: affected } : {}),
    ...(location || artifactId ? { locator: { ...(artifactId ? { artifactId } : {}), location: location || '整份成果' } } : {}),
    ...(added.length ? { acceptanceConditions: [...existing, ...added], ...(tasks ? { tasks } : {}) } : {}),
  };
}

export function workspaceDecisionInput(values, work, decision) {
  if (!decision || decision.revision !== work.revision || workText(decision.answer).trim()) throw new Error('这项决定已经处理或属于旧要求。草稿已保留，请查看最新记录。');
  if (decision.acceptance && !['确认通过', '退回修改'].includes(values.answer)) throw new Error('请先核对本次成果，选择确认通过或退回修改。');
  return { expectedRevision: values.expectedRevision ?? work.revision, answer: inputText(values.answer, 4000, '决定') };
}

export function workspaceFailureNotes(task) {
  const title = workText(task.diagnosis?.title), guidance = workText(task.diagnosis?.guidance);
  return [...new Set([title, workText(task.lastFailure), guidance, workText(task.resumeCondition)].filter(Boolean))];
}

export function workspaceResumeInput(values, work) {
  const stalled = array(work?.tasks).filter(task => task.status === 'stalled').map(task => task.id);
  if (!stalled.length || work.status === 'budget_exhausted') throw new Error('当前没有可用新证据继续的暂停部分。请先核对最新记录。');
  const taskIds = values.taskIds === undefined && stalled.length === 1 ? stalled : array(values.taskIds);
  if (!taskIds.length) throw new Error('请选择这条线索适用的暂停模块。');
  if (new Set(taskIds).size !== taskIds.length || taskIds.some(id => !stalled.includes(id)) || values.expectedRevision !== undefined && values.expectedRevision !== work.revision) {
    throw new Error('暂停模块或要求版本已变化，请重新选择要继续的模块。');
  }
  const selected = work.tasks.filter(task => taskIds.includes(task.id));
  const inspect = selected.some(task => task.diagnosis?.requiresInspection === true);
  if (inspect && values.inspected !== true) throw new Error('请先核对所选执行的工作目录和命令记录，再确认已检查现场。');
  const expectedAttempts = Object.fromEntries(selected.map(task => [task.id, task.attempts]));
  if (!selected.every(task => counter(task.attempts))) throw new Error('执行次数未确认，请重新读取工作。');
  return { expectedRevision: work.revision, evidence: inputText(values.evidence, 8000, '新的线索'), taskIds,
    expectedAttempts, ...(inspect ? { inspected: true } : {}) };
}

export function workspaceLessonInput(draft, { work, projectLessons }) {
  if (work.status !== 'completed' || !uuid(work.delivery?.runId) || !projectLessons?.eligible.includes(draft.conditionId)) {
    throw new Error('请重新读取工作并选择通过最终验收的条件。');
  }
  const note = inputText(draft.note, 500, '项目经验');
  if (new TextEncoder().encode(note).length > 1200) throw new Error('经验内容请控制在 1200 个 UTF-8 字节内，约 400 个汉字。');
  return { expectedRevision: work.revision, deliveryRunId: work.delivery.runId, conditionId: draft.conditionId, kind: draft.kind, note };
}

export function workspaceErrorMessage(error) {
  const messages = {
    revision_conflict: '要求已从其他入口更新。草稿已保留；请核对最新方案，再按最新要求提交。',
    preferences_conflict: '执行偏好已从其他入口更新。草稿已保留，请核对后重新保存。',
    priority_conflict: '排队优先级已变化，请重新读取并选择优先级。',
    incremental_unavailable: '当前成果或模块范围已变化。请清除指定模块，核对后重新提交。',
    dedupe_conflict: '这次提交的标识已用于不同要求。请刷新核对已保存的工作，避免重复提交。',
    work_not_found: '这项工作不存在或已不在授权范围内。',
    artifact_not_found: '这份成果已不可读取，请刷新工作后重新选择。',
    artifact_not_ready: '成果记录已保存，内容暂未就绪。请重新读取工作后再试。',
    invalid_plan: '方案中的执行模块或完成条件不一致。草稿已保留，请核对方案后重试。',
    work_budget_shortfall: '剩余执行次数不足。请在「协作进度」核对总额度和必要步骤。',
    budget_conflict: '工作状态、可用时长或执行次数已变化，请刷新核对后再增加额度。',
    revision_limit: '这项工作已达到可保留的要求版本上限。现有成果与草稿仍保留，请另建工作继续。',
    decision_not_found: '这项决定已不属于当前要求，请查看最新记录。',
    decision_resolved: '这项决定已经处理。草稿已保留；如需改变决定，请追加要求。',
    no_new_evidence: '这条线索已经尝试过。请补充新的证据或不同的具体修复思路。',
    lesson_check_required: '请先指定要核对的文件或准确命令，再引用项目经验。',
    lesson_source_changed: '验收版本或项目授权已变化，请重新读取后核对来源。',
    lesson_duplicate: '这个验收项已有相同的有效经验。',
    lesson_limit: '本项目已有 32 条有效经验，请先停用不再适用的条目。',
    lesson_not_found: '这条经验已不在当前项目中，请重新读取。',
    inspection_required: '这次执行的结果尚未确认。请检查已保存的现场，再确认对应的执行次数。',
    resume_conflict: '需要继续的部分已发生变化，请核对最新进展。',
    scope_disabled: '这个设备项目已停用。已有成果仍可查看，启用后才能继续。',
    scope_reconfirmation: '项目授权有变化，请在设备与项目中核对绑定后继续。',
    device_unavailable: '设备暂不可用。工作与草稿已保留，请检查设备连接。',
    workspace_disabled: '工作空间执行尚未启用，已有工作仍可查看。',
    workspace_runtime_unavailable: '本地执行尚未就绪。已有成果仍可查看，请核对设备的执行配置后继续。',
    scope_forbidden: '这项工作已不在当前授权中，请选择已授权的设备项目。',
  };
  if (Object.hasOwn(messages, error?.code)) return messages[error.code];
  if (error?.status === 409) return '工作已发生变化。草稿已保留，请刷新核对后再提交。';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求尚未确认，草稿已保留。先刷新核对；重试会沿用同一次提交标识。';
  return workText(error?.message) || '暂时无法连接服务。已读取的成果与草稿会保留，请稍后重试。';
}

/** Keep the original body AND revision across ambiguous responses, including after a refresh. */
export function createWorkspaceRequests(makeKey) {
  const tickets = new Map();
  return {
    retry(channel, identity) {
      const current = tickets.get(channel);
      if (current?.signature === JSON.stringify(identity)) return current.payload;
    },
    prepare(channel, input, identity) {
      const { expectedRevision, requestKey, ...content } = input;
      const signature = JSON.stringify(identity ?? content), current = tickets.get(channel);
      if (current?.signature === signature) return current.payload;
      const payload = { ...input, requestKey: makeKey() };
      tickets.set(channel, { signature, payload }); return payload;
    },
    pending(channel) { return tickets.has(channel); },
    complete(channel) { tickets.delete(channel); },
    reject(channel, error) { if (error?.status >= 400 && error.status < 500 && error.status !== 408) tickets.delete(channel); },
  };
}
