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
    revision: item.revision, plan: { goal: workText(item.plan.goal), plan: item.plan.plan, constraints: array(item.plan.constraints).filter(value => typeof value === 'string'), acceptanceConditions: array(item.plan.acceptanceConditions).filter(condition => typeof condition?.text === 'string') },
  }));
  return { work, runs: array(data.runs), approvals: array(data.approvals).filter(item => uuid(item?.id) && item.scopeKey === work.scopeKey), revisionPlans };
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
export function workConditions(work, revision = work?.revision) {
  const tasks = new Set(array(work?.tasks).map(task => task.id)), delivery = work?.delivery, published = work?.published;
  const finalTree = delivery && typeof published?.treeOid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(published.treeOid) && typeof published.manifestDigest === 'string' && /^[a-f0-9]{64}$/.test(published.manifestDigest) && delivery.treeOid === published.treeOid && delivery.manifestDigest === published.manifestDigest;
  return array(work?.acceptanceConditions).map(condition => {
    const evidence = array(work?.evidence).filter(item => item.revision === revision && tasks.has(item.taskId) && array(item.conditionIds).includes(condition.id));
    const finalEvidence = evidence.filter(item => finalTree && item.taskId === delivery.taskId && item.treeOid === published.treeOid && item.manifestDigest === published.manifestDigest);
    const passed = finalEvidence.some(item => workEvidenceMatches(condition, item));
    return { ...condition, evidence, finalEvidence, state: passed ? 'passed' : finalEvidence.some(item => item.passed === false) ? 'failed' : 'pending' };
  });
}

export function pendingWorkDecisions(work) {
  const tasks = array(work?.tasks), known = new Set(tasks.map(task => task.id));
  const affected = decision => {
    const ids = new Set(array(decision.taskIds).filter(id => known.has(id)));
    if (!ids.size) return 0;
    let prior;
    do { prior = ids.size; for (const task of tasks) if (array(task.dependsOn).some(id => ids.has(id))) ids.add(task.id); } while (prior !== ids.size);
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
  const verified = !!work.delivery && !!work.published?.treeOid && work.delivery.treeOid === work.published.treeOid && work.delivery.manifestDigest === work.published.manifestDigest && conditions.length > 0 && conditions.every(condition => condition.state === 'passed') && tasks.length > 0 && tasks.every(task => task.status === 'verified') && tasks.some(task => task.id === work.delivery.taskId && task.status === 'verified') && artifacts.some(item => item.revision === work.revision && item.taskId === work.delivery.taskId && item.bytes > 0) && pendingWorkDecisions(work).length === 0;
  if (work.status === 'completed' && verified) return { label: '本轮已验证完成', tone: 'success', description: '当前要求的全部完成条件与执行模块均有验证记录，成果可查看。', complete: true };
  if (work.status === 'completed') return { label: '等待核对验证记录', tone: 'attention', description: '服务报告本轮完成，但当前记录不足以核对全部条件。请重新读取。', complete: false };
  const states = {
    accepted: ['方案已接收', 'muted', '目标与方案已保存，等待本地执行。'],
    running: ['正在推进', 'working', tasks.some(task => task.status === 'running') ? `${tasks.filter(task => task.status === 'running').map(task => task.title).join('、')}正在执行，已交回的成果仍可查看。` : '执行要求已保存，等待下一次本地执行记录。'],
    blocked: ['有待确认事项', 'attention', '查看对应位置的待确认事项；已交回的部分仍然保留。'],
    stalled: ['等待新的线索', 'attention', '相应部分已暂停。保存新的证据或具体修复思路后可以继续。'],
    budget_exhausted: ['本轮执行额度已用完', 'attention', '已停止新执行，现有成果与验证记录已保留。'],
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
  return { engines, models, thinkingLevels, preference: { preferredHarness, model, thinking }, defaultLabel: defaultHarness ? `项目默认（${defaultHarness.label}）` : '项目默认' };
}

/** Changing execution choices must retain automation, budgets and module engine allowances. */
export function workspaceExecutionPreferences(values, existing = {}) {
  const selection = object(values), preferredHarness = workText(selection.preferredHarness), model = workText(selection.model), thinking = workText(selection.thinking);
  if (selection.preferredHarness !== undefined && typeof selection.preferredHarness !== 'string' || preferredHarness && !Object.hasOwn(harnessNames, preferredHarness)) throw new Error('请选择当前项目已上报的引擎。');
  if (selection.model !== undefined && typeof selection.model !== 'string' || model && (!preferredHarness || !modelIdPattern.test(model))) throw new Error('请先选择引擎，再选择有效的模型。');
  if (selection.thinking !== undefined && typeof selection.thinking !== 'string' || thinking && (preferredHarness !== 'pi' || !Object.hasOwn(thinkingNames, thinking))) throw new Error('请选择当前模型支持的思考等级。');
  const result = { ...object(existing) };
  delete result.preferredHarness; delete result.model; delete result.thinking;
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
  return `引擎：${Object.hasOwn(harnessNames, workText(saved.preferredHarness)) ? harnessNames[saved.preferredHarness] : '项目默认'}；模型：${workText(saved.model) || 'CLI 默认'}；思考等级：${Object.hasOwn(thinkingNames, workText(saved.thinking)) ? thinkingNames[saved.thinking] : '默认'}`;
}

export function workspacePreferencesRevisionInput(values, work) {
  if (!positive(work?.revision)) throw new Error('请先读取当前要求版本。');
  const preferences = workspaceExecutionPreferences(values, work.preferences);
  return { expectedRevision: work.revision, request: `调整执行偏好。${workspaceExecutionSummary(preferences)}。`, preferences };
}

export function workspaceCreateInput(values) {
  const scopeKey = inputText(values.scopeKey, 180, '设备与项目');
  const goal = inputText(values.goal, 8000, '交付目标');
  const plan = inputText(values.plan, 16000, '已定方案', true) || goal;
  const conditions = lines(values.acceptanceCriteria, '完成条件');
  if (!conditions.length) throw new Error('请至少填写一项可核对的完成条件。');
  const acceptanceConditions = conditions.map((text, index) => ({ id: `condition_${index + 1}`, text, verification: 'command' }));
  return {
    scopeKey, title: Array.from(goal.split(/\r\n|\r|\n/)[0]).slice(0, 90).join(''), goal, plan,
    constraints: lines(values.constraints, '约束'), acceptanceConditions,
    preferences: { ...workspaceExecutionPreferences(values.execution), automation: { allowFileWrites: values.allowFileWrites === true, allowDeclaredChecks: values.allowDeclaredChecks === true } },
    tasks: [{ id: 'delivery', title: '完成目标并交回成果与验证记录', instructions: goal, kind: 'implementation', dependsOn: [], conditionIds: acceptanceConditions.map(condition => condition.id) }],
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
    used.add(id); return { id, text, verification: 'command' };
  });
  if (existing.length + added.length > 64) throw new Error('此工作最多保存 64 项完成条件。');
  let tasks;
  if (added.length) {
    const current = array(work.tasks).filter(task => !['delivery', 'repair'].includes(task.kind) && !task.id.startsWith('__') && !task.id.startsWith('peer_') && !task.id.startsWith('integrate_'));
    if (!current.length) throw new Error('当前方案缺少执行模块，请先重新读取。');
    const target = current.findLast(item => item.kind === 'verification') ?? current.at(-1);
    tasks = current.map(task => ({ id: task.id, title: task.title, instructions: task.instructions, kind: task.kind, dependsOn: array(task.dependsOn), conditionIds: [...array(task.conditionIds), ...(task.id === target.id ? added.map(item => item.id) : [])], ...(task.harness ? { harness: task.harness } : {}) }));
  }
  return {
    expectedRevision: values.expectedRevision ?? work.revision, request,
    ...(location || artifactId ? { locator: { ...(artifactId ? { artifactId } : {}), location: location || '整份成果' } } : {}),
    ...(added.length ? { acceptanceConditions: [...existing, ...added], tasks } : {}),
  };
}

export function workspaceDecisionInput(values, work, decision) {
  if (!decision || decision.revision !== work.revision || workText(decision.answer).trim()) throw new Error('这项决定已经处理或属于旧要求。草稿已保留，请查看最新记录。');
  return { expectedRevision: values.expectedRevision ?? work.revision, answer: inputText(values.answer, 4000, '决定') };
}

export function workspaceResumeInput(values, work) {
  const taskIds = array(work?.tasks).filter(task => task.status === 'stalled').map(task => task.id);
  if (!taskIds.length || work.status === 'budget_exhausted') throw new Error('当前没有可用新证据继续的暂停部分。请先核对最新记录。');
  return { expectedRevision: values.expectedRevision ?? work.revision, evidence: inputText(values.evidence, 8000, '新的线索'), taskIds };
}

export function workspaceErrorMessage(error) {
  const messages = {
    revision_conflict: '要求已从其他入口更新。草稿已保留；请核对最新方案，再按最新要求提交。',
    dedupe_conflict: '这次提交的标识已用于不同要求。请刷新核对已保存的工作，避免重复提交。',
    work_not_found: '这项工作不存在或已不在授权范围内。',
    artifact_not_found: '这份成果已不可读取，请刷新工作后重新选择。',
    artifact_not_ready: '成果记录已保存，内容暂未就绪。请重新读取工作后再试。',
    invalid_plan: '方案中的执行模块或完成条件不一致。草稿已保留，请核对方案后重试。',
    revision_limit: '这项工作已达到可保留的要求版本上限。现有成果与草稿仍保留，请另建工作继续。',
    decision_not_found: '这项决定已不属于当前要求，请查看最新记录。',
    decision_resolved: '这项决定已经处理。草稿已保留；如需改变决定，请追加要求。',
    no_new_evidence: '这条线索已经尝试过。请补充新的证据或不同的具体修复思路。',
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
