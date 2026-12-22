import {
  artifactContentUrl, artifactSelectionLocation, createWorkspaceRequests, pendingWorkDecisions, workArtifacts, workConditions,
  workScopeLabel, workState, workText, workTime, workEvidenceMatches, workspaceCreateInput, workspaceDecisionInput,
  workspaceDetail, workspaceErrorMessage, workspaceGroups, workspaceLessonInput, workspaceList, workspaceQueue, workspaceReceipt, workspaceReviewQuality,
  workspaceResumeInput, workspaceRevisionInput, workspaceWorkIdFromSearch, workspaceExecutionChoices, workspaceExecutionSummary,
  workspacePreferencesRevisionInput, workspaceCollaboration, workspaceFailureNotes, workspaceStartBudget, workspaceIncreaseInput, workspaceFailoverLabel,
} from './workspace-model.js';
import { approvalAvailability, approvalPreview, runtimeErrorMessage } from './runtime-model.js';

const node = (tag, content = '', className = '') => { const item = document.createElement(tag); item.textContent = content; if (className) item.className = className; return item; };
const timestamp = value => workTime(value) ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '时间未记录';
const sourceLabel = value => ['browser', 'admin', 'operator'].includes(value) ? '工作空间' : workText(value).startsWith('mcp:') ? '授权客户端' : workText(value) || '交接入口';
const taskLabels = { pending: '等待推进', queued: '已排入执行', running: '正在执行', verified: '已验证', blocked: '等待确认', stalled: '等待新线索', reused: '沿用上版文件' };
const routeLabels = { assignment: '模块指定', preference: '工作偏好', default: '项目默认', available: '可用引擎', resume: '延续原会话', author: '由原引擎修复', independent: '独立核对', load: '并行负载较低', history: '同类任务验证记录', latency: '同类任务耗时较短', tokens: '同类任务用量较低', failover: '安全切换后的新会话', isolation: '避开本版近期发生故障的引擎' };
const array = value => Array.isArray(value) ? value : [];
const amount = value => value.toLocaleString('zh-CN');
const duration = ms => ms < 1000 ? `${ms} 毫秒` : ms < 60000 ? `${(ms / 1000).toFixed(1)} 秒`
  : `${Math.floor(ms / 60000)} 分 ${Math.floor(ms % 60000 / 1000)} 秒`;
const clock = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
const runOutcomes = { completed: '已返回', failed: '失败', deferred: '等待审批', cancelled: '已取消', interrupted: '已中断' };

function routeExplanation(route) {
  const reason = Object.hasOwn(routeLabels, route.reason) ? routeLabels[route.reason] : '执行记录';
  const { by, candidates } = route.selection ?? {};
  const labels = { history: '近期同类验证通过', load: '同时执行', latency: '同类调用耗时中位数', tokens: '同类输入与输出 Token 中位数' };
  if (!Object.hasOwn(labels, by)) return reason;
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const samples = array(candidates).slice(0, 3).map(item => {
    if (!['codex', 'claude', 'pi'].includes(item?.harness)) return;
    if (by === 'load' && valid(item.active)) return `${item.harness} ${item.active} 项`;
    if (by === 'history' && valid(item.passed) && valid(item.attempts) && item.passed <= item.attempts) {
      return `${item.harness} ${item.attempts ? `${item.passed}/${item.attempts}` : '暂无记录'}`;
    }
    if (!valid(item.measured) || item.measured < 2) return;
    if (by === 'latency' && valid(item.medianMs)) return `${item.harness} ${duration(item.medianMs)}（${item.measured} 次）`;
    if (by === 'tokens' && valid(item.medianTokens)) return `${item.harness} ${amount(item.medianTokens)}（${item.measured} 次）`;
  }).filter(Boolean);
  return samples.length >= 2 ? `${reason}。选择时${labels[by]}：${samples.join('、')}` : reason;
}

function attemptLine(attempt) {
  const { metrics, from, to, running, verified, outcome } = attempt;
  const result = running ? '执行中' : attempt.reviewVerdict === 'changes_requested' ? '要求修复' : attempt.reviewVerdict === 'pass' ? '复核通过'
    : verified === true ? '已验证' : verified === false ? '未通过'
    : Object.hasOwn(runOutcomes, outcome) ? runOutcomes[outcome] : '已结束';
  const line = node('div', '', 'ws-attempt');
  line.append(node('p', `${clock(from)} – ${running ? '进行中' : clock(to)} · ${result}${to !== undefined ? ` · ${duration(to - from)}` : ''}`));
  if (attempt.failure) line.append(node('p', `当次诊断：${attempt.failure}${attempt.requiresInspection ? ' · 当时需要核对执行现场' : ''}`, 'ws-time-reason'));
  if (attempt.failover) line.append(node('p', attempt.failover, 'ws-plan-note'));
  if (attempt.engine && attempt.route && metrics?.kind !== 'runner') line.append(node('p', `${attempt.engine} · ${routeExplanation(attempt.route)}`));
  if (metrics?.kind === 'runner') line.append(node('p', '仅 Runner 处理，未调用引擎'));
  else if (metrics) {
    const usage = metrics.usage;
    line.append(node('p', `${attempt.engine || '引擎'} ${duration(metrics.adapterMs)} · 提示词 ${amount(metrics.promptBytes)} 字节`),
      node('p', usage ? `输入 ${amount(usage.inputTokens)} · 输出 ${amount(usage.outputTokens)} Token` : 'Token 未上报'));
  } else if (!running) line.append(node('p', '引擎耗时与 Token 未上报'));
  return line;
}

function timelineBar(row, stats) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ws-time-track'); svg.setAttribute('aria-hidden', 'true');
  for (const { from, to, running } of row.attempts) {
    if (to === undefined || !stats.span) continue;
    const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bar.setAttribute('x', `${100 * (from - stats.start) / stats.span}%`);
    bar.setAttribute('width', `${100 * (to - from) / stats.span}%`);
    bar.setAttribute('height', '100%'); bar.setAttribute('rx', '2');
    if (running) bar.setAttribute('class', 'is-running');
    svg.append(bar);
  }
  return svg;
}

/** The entry shell owns authentication and CSRF. api is its existing same-origin helper. */
export function createWorkspaceConsole({ api, notify = () => {}, onManageScopes } = {}) {
  const $ = id => document.getElementById(id), root = $('console-view-workspaces');
  if (!root) return { update() {}, setVisible() {}, refresh: async () => {}, openWorkspace: async () => {} };
  const signatures = new Map(), cache = new Map(), startDrafts = new Map(), revisionDrafts = new Map(), decisionDrafts = new Map(), recoveryDrafts = new Map(), preferenceDrafts = new Map();
  const lessonDrafts = new Map(), increaseDrafts = new Map(), priorityDrafts = new Map();
  const requests = createWorkspaceRequests(() => crypto.randomUUID()), approvalBusy = new Set(), approvalErrors = new Map(), approvalSettled = new Set();
  let devices = [], scopeEngines = [], executionFailed = false, list, detail, activeScope = '', selectedId = '', mode = 'overview', selectedArtifactId = '', artifactPinned = false;
  let initialized = false, visible = false, syncFailed = false, detailFailed = false, selection = 0, mutation = 0, inFlight, timer;
  let startBusy = false, detailLoading = false, startRenderedScope, revisionRenderedId, recoveryRenderedId, lastSync = 0;
  let selectionMode, selectedRegion, filter = 'all', overviewScope = '', activeActionKey = '', contextTab = 'plan', contextOpener, actionEngaged = false;
  let pendingRestore = typeof location === 'undefined' ? '' : workspaceWorkIdFromSearch(location.search);
  function writeSelection(id = '') {
    if (typeof location === 'undefined' || typeof history === 'undefined' || typeof history.replaceState !== 'function') return;
    const params = new URLSearchParams(location.search);
    if (id) params.set('work', id); else params.delete('work');
    history.replaceState(null, '', `${location.pathname || '/'}${params.size ? `?${params}` : ''}${location.hash || '#workspaces'}`);
  }
  const activeWork = () => detail?.work;
  const scopeFor = key => list?.scopes.find(item => item.scopeKey === key);
  const labelFor = key => workScopeLabel(scopeFor(key), devices) || key;
  const isActive = () => initialized && visible && !document.hidden;
  const canWrite = key => isActive() && !syncFailed && !detailFailed && !!list?.enabled && !!list?.configured && !!list?.localCli && scopeFor(key)?.enabled === true;
  const startDraft = () => {
    if (!startDrafts.has(activeScope)) startDrafts.set(activeScope, { goal: '', plan: '', acceptance: '', constraints: '', autoPlan: false, allowFileWrites: false, allowDeclaredChecks: false, ...executionDraft(), step: 1, message: '', error: false });
    return startDrafts.get(activeScope);
  };
  const revisionDraft = id => {
    if (!revisionDrafts.has(id)) revisionDrafts.set(id, { text: '', acceptance: '', location: '', artifactId: '', open: false, message: '', error: false, busy: false, baseRevision: cache.get(id)?.revision });
    return revisionDrafts.get(id);
  };
  const executionSelection = preferences => ({ preferredHarness: workText(preferences?.preferredHarness), model: workText(preferences?.model), thinking: workText(preferences?.thinking),
    ...(!preferences?.preferredHarness && preferences?.routing === 'adaptive' ? { routing: 'adaptive', ...(preferences.failover ? { failover: true } : {}) } : {}) });
  function executionDraft(preferences) {
    const execution = executionSelection(preferences);
    return { execution, executionIntent: JSON.stringify(execution) };
  }
  function preferenceDraft(work) {
    const source = JSON.stringify([work.revision, work.preferencesVersion, work.preferences]);
    if (!preferenceDrafts.has(work.id)) preferenceDrafts.set(work.id, { ...executionDraft(work.preferences), edited: false, source, baseRevision: work.revision, busy: false, message: '', error: false });
    const draft = preferenceDrafts.get(work.id);
    if (draft.source !== source && !draft.edited && !draft.busy) {
      Object.assign(draft, executionDraft(work.preferences)); draft.source = source; draft.baseRevision = work.revision; draft.executionNotice = '';
    }
    return draft;
  }
  function reconcileExecution(draft, scopeKey) {
    const choices = workspaceExecutionChoices({ scopeKey, scopeEngines, preference: draft.execution });
    if (!executionFailed && JSON.stringify(draft.execution) !== JSON.stringify(choices.preference)) {
      draft.execution = choices.preference;
      draft.executionNotice = '当前项目未上报原选择的执行能力，已恢复可用的默认值。保存后生效。';
    }
    return executionFailed ? { ...choices, preference: draft.execution } : choices;
  }
  function renderExecution(prefix, draft, scopeKey, disabled) {
    const choices = reconcileExecution(draft, scopeKey);
    if (prefix === 'wsStart') {
      $('wsAutoPlan').checked = draft.autoPlan;
      $('wsAutoPlan').disabled = disabled || executionFailed || (!draft.autoPlan && !choices.planningAvailable);
      const direct = $('wsDirectDelivery');
      direct.checked = !!draft.directDelivery;
      direct.closest('label').hidden = !direct.checked && !choices.directDeliveryAvailable;
      direct.disabled = disabled || executionFailed || !direct.checked && (!choices.directDeliveryAvailable || draft.autoPlan || !!draft.reviewHarness || !!choices.preference.routing);
      $('wsPlanningHint').textContent = choices.planningAvailable
        ? '先只读检查项目。独立模块可并行，修改范围重叠时顺序执行。追加要求时优先判断能否复用上版文件。'
        : '自动分工需要已连接且支持规划的 Runner。可先按原方案直接执行。';
      $('wsAcceptanceHint').textContent = draft.autoPlan
        ? '一行一项。也可留空，届时由你对照目标核对最终成果。'
        : '一行一项。未指定检查方式的条件，交付时由你核对成果与执行证据。';
    }
    const reviewer = draft.reviewHarness || '';
    const allowed = prefix === 'wsPreferences' ? activeWork()?.preferences?.allowedHarnesses : undefined;
    const pool = choices.engines.filter(item => !allowed || allowed.includes(item.id));
    const adaptive = choices.preference.routing === 'adaptive';
    const direct = prefix === 'wsStart' ? draft.directDelivery : activeWork()?.delivery?.direct;
    const failover = $(`${prefix}Failover`), ready = choices.failoverAvailable && pool.length >= 2;
    failover.checked = !!draft.execution.failover;
    failover.closest('label').hidden = !adaptive;
    failover.disabled = disabled || executionFailed || !adaptive || !ready && !failover.checked;
    $(`${prefix}FailoverHint`).textContent = !ready ? '需要支持故障切换的在线 Runner 和至少两个获准引擎。可取消勾选。'
      : '仅未启动的引擎，或遇到网络、限流故障且文件树未变的只读规划，可用其他获准引擎新开一次会话。占用执行额度。新任务优先避开本版近 5 分钟的故障引擎。不会重试写入。';
    const engines = (pool.length >= 2 && !direct) || adaptive ? [...choices.engines, { id: '__adaptive', label: '按任务自动选择' }] : choices.engines;
    const unavailable = reviewer && !choices.reviewers.some(item => item.id === reviewer);
    const reviewers = unavailable ? [...choices.reviewers, { id: reviewer, label: `已选：${reviewer}（暂不可用）` }] : choices.reviewers;
    for (const [suffix, options, selected, placeholder] of [
      ['Harness', engines, adaptive ? '__adaptive' : choices.preference.preferredHarness, choices.defaultLabel],
      ['Model', choices.models, choices.preference.model, 'CLI 默认'],
      ['Thinking', choices.thinkingLevels, choices.preference.thinking, '默认'],
      ...(prefix === 'wsStart' ? [['Reviewer', reviewers, reviewer, '按需复核']] : []),
    ]) {
      const select = $(`${prefix}${suffix}`);
      const displayed = executionFailed && selected && !options.some(choice => choice.id === selected) ? [...options, { id: selected, label: `已选：${selected}（等待核对）` }] : options;
      changed(`${prefix}${suffix}`, select, [displayed, selected, placeholder, !!direct], () => {
        const fallback = node('option', suffix === 'Reviewer' && direct ? '直接交付，不另开复核' : placeholder); fallback.value = ''; select.replaceChildren(fallback);
        for (const choice of displayed) { const option = node('option', choice.label); option.value = choice.id; select.append(option); }
        select.value = selected;
      });
      select.disabled = disabled || executionFailed || !options.length || !!direct && suffix === 'Reviewer';
      if (suffix === 'Reviewer') select.closest('label').hidden = !options.length;
    }
    const routeNote = adaptive ? `优先独立核对和同类验证表现，再看负载。样本可比时参考耗时与 Token。任务内容可能发送到不同引擎。当前可用：${pool.map(item => item.label).join('、') || '暂无'}。` : '';
    $(`${prefix}ExecutionNote`).textContent = [draft.executionNotice, executionFailed ? '暂时无法读取执行能力，已保留选择与草稿。重新读取成功后再保存。' : routeNote || (!choices.engines.length ? '当前项目尚未上报引擎与模型，沿用项目与 CLI 默认。' : !choices.preference.preferredHarness ? '选择已上报的引擎后，可选择模型与支持的思考等级。' : !choices.models.length ? '此引擎未上报可选模型，使用 CLI 默认；思考等级以模型上报能力为准。' : '模型与思考偏好仅用于所选引擎；模块指定其他引擎时沿用其 CLI 默认。')].filter(Boolean).join(' ');
  }
  function renderPreferences(work) {
    const draft = preferenceDraft(work), pending = actionItems(work).length > 0;
    const disabled = draft.busy || executionFailed || revisionDraft(work.id).busy || pending || work.status === 'budget_exhausted' || !canWrite(work.scopeKey);
    $('wsExecutionSummary').textContent = `已保存：${workspaceExecutionSummary(work.preferences)}。`;
    renderExecution('wsPreferences', draft, work.scopeKey, disabled);
    const changed = JSON.stringify(draft.execution) !== JSON.stringify(executionSelection(work.preferences));
    $('wsPreferencesForm').setAttribute('aria-busy', String(draft.busy));
    $('wsPreferencesReset').disabled = disabled;
    $('wsPreferencesSubmit').disabled = disabled || !changed && !requests.pending(`preferences:${work.id}`);
    $('wsPreferencesSubmit').textContent = draft.busy ? '正在保存…' : draft.baseRevision !== work.revision ? '核对后按新版本保存' : '保存执行偏好';
    $('wsPreferencesRevision').textContent = pending ? '先处理当前待确认事项，偏好草稿会保留。' : work.status === 'budget_exhausted' ? '本轮执行额度已用完，已保存的偏好与草稿保留。' : draft.baseRevision !== work.revision ? `当前要求已从第 ${draft.baseRevision} 版更新到第 ${work.revision} 版。请核对已保存的偏好；提交会按最新要求保存。` : '仅影响尚未启动的模块，不会重新执行或改变要求版本。';
    status('wsPreferencesStatus', draft.message, draft.error);
  }
  const recoveryDraft = id => {
    if (!recoveryDrafts.has(id)) recoveryDrafts.set(id, { evidence: '', message: '', error: false, busy: false });
    return recoveryDrafts.get(id);
  };
  function status(id, message = '', error = false) {
    const item = $(id); item.textContent = message; item.classList.toggle('is-error', error); item.setAttribute('role', error ? 'alert' : 'status');
  }
  function button(label, callback, key = '', className = 'ws-button ws-secondary') {
    const item = node('button', label, className); item.type = 'button';
    if (key) item.dataset.wsKey = key;
    item.addEventListener('click', callback); return item;
  }
  function link(label, href, download = '') {
    const item = node('a', label, 'ws-button ws-secondary'); item.href = href;
    if (download) item.download = download; else { item.target = '_blank'; item.rel = 'noopener noreferrer'; }
    return item;
  }
  function empty(target, text) { target.replaceChildren(node('p', text, 'ws-empty')); }
  function changed(key, target, value, draw, preserveForm = false) {
    const signature = JSON.stringify(value);
    if (signatures.get(key) === signature || preserveForm && target.contains(document.activeElement)) return;
    const focusKey = target.contains(document.activeElement) ? document.activeElement.dataset.wsKey : '';
    signatures.set(key, signature); draw();
    if (focusKey && !root.contains(document.activeElement)) {
      const replacement = [...root.querySelectorAll('[data-ws-key]')].find(item => item.dataset.wsKey === focusKey);
      (replacement && !replacement.disabled ? replacement : $('wsTitle')).focus({ preventScroll: true });
    }
  }
  function adopt(work) {
    const prior = cache.get(work.id);
    if (prior && (prior.revision > work.revision || prior.revision === work.revision && workTime(prior.updatedAt) > workTime(work.updatedAt))) work = prior;
    cache.set(work.id, work);
    if (list) list.works = [work, ...list.works.filter(item => item.id !== work.id)].filter(item => !activeScope || item.scopeKey === activeScope);
    return work;
  }
  function show(next, focus = false) {
    mode = next;
    if (mode !== 'detail') { cancelArtifactSelection(); closeContext(false); renderLessons(); }
    $('wsOverview').hidden = mode !== 'overview'; $('wsInitiation').hidden = mode !== 'start'; $('wsDetail').hidden = mode !== 'detail';
    render();
    if (focus) {
      $(mode === 'detail' ? 'wsDetail' : mode === 'start' ? 'wsInitiation' : 'wsOverview').scrollIntoView?.({ block: 'start' });
      $(mode === 'detail' ? 'wsTitle' : mode === 'start' ? 'wsStartTitle' : 'wsOverviewTitle').focus({ preventScroll: true });
    }
  }
  function renderScopes() {
    const choices = list?.scopes ?? [];
    changed('scopes', $('wsScope'), [choices.map(item => [item.scopeKey, item.enabled, labelFor(item.scopeKey)]), activeScope], () => {
      const select = $('wsScope'), all = node('option', '所有已授权项目'); all.value = ''; select.replaceChildren(all);
      for (const scope of choices) { const option = node('option', `${labelFor(scope.scopeKey)}${scope.enabled ? '' : ' · 已停用'}`); option.value = scope.scopeKey; select.append(option); }
      select.value = activeScope;
    });
    $('wsStartScope').disabled = startBusy;
    changed('start-scopes', $('wsStartScope'), [choices.map(item => [item.scopeKey, item.enabled, labelFor(item.scopeKey)]), activeScope], () => {
      const select = $('wsStartScope'), placeholder = node('option', '选择目标项目'); placeholder.value = ''; select.replaceChildren(placeholder);
      for (const scope of choices) { const option = node('option', `${labelFor(scope.scopeKey)}${scope.enabled ? '' : ' · 已停用'}`); option.value = scope.scopeKey; select.append(option); }
      select.value = activeScope;
    });
    $('wsScopeEmpty').hidden = !list || choices.length > 0;
    const scope = scopeFor(activeScope), device = devices.find(item => item.id === scope?.deviceId);
    $('wsScopeHint').textContent = !list ? '读取已有的设备与项目绑定。' : !choices.length ? '尚无已绑定的设备项目。' : scope ? `${labelFor(activeScope)}${scope.enabled ? '' : ' · 已停用'}${device?.online === false ? ' · 设备离线，已保存的成果仍可查看' : ''}` : '查看已授权项目中的工作；开始时选择具体项目。';
    $('wsNew').disabled = !isActive() || !list;
    $('wsNew').title = '';
    const unavailable = list && (!list.enabled ? '工作空间执行尚未启用。已保存的工作与成果仍可查看。' : !list.configured || !list.localCli ? '本地执行尚未就绪。请在设备与项目中核对连接与执行配置；已有成果仍可查看。' : choices.length && choices.every(item => !item.enabled) ? '已绑定项目均已停用，启用一个项目后即可开始新工作。' : '');
    $('wsAvailability').hidden = !unavailable; $('wsAvailability').textContent = unavailable || '';
    $('wsSync').textContent = syncFailed ? '连接中断 · 保留已读取记录' : lastSync ? `同步于 ${timestamp(lastSync)}` : '等待同步';
  }
  const needsAttention = work => pendingWorkDecisions(work).length > 0 || ['blocked', 'stalled', 'budget_exhausted'].includes(work.status) || work.tasks.some(task => ['blocked', 'stalled'].includes(task.status));
  function renderOverview() {
    const all = array(list?.works).filter(work => !activeScope || work.scopeKey === activeScope);
    const counts = { all: all.length, attention: all.filter(needsAttention).length, active: all.filter(work => ['accepted', 'running'].includes(work.status)).length, completed: all.filter(work => workState(work).complete).length };
    const decisions = all.reduce((sum, work) => sum + pendingWorkDecisions(work).length, 0);
    const queued = all.filter(work => work.queue?.position).length;
    const progress = queued ? `${all.filter(work => work.queue?.running).length} 项执行中，${queued} 项排队中`
      : decisions ? `${counts.active} 项工作进行中` : `${counts.active} 项进行中`;
    $('wsOverviewTitle').textContent = !list ? syncFailed ? '暂时无法读取工作。' : '正在读取你的工作。' : !all.length ? '从一个明确的目标开始。' : decisions ? `${decisions} 项决定等你确认，${progress}。` : counts.attention ? `${counts.attention} 项工作需要你的关注，${progress}。` : queued ? `${progress}。` : counts.active ? `工作正在继续，${progress}。` : counts.completed === all.length ? '成果已就绪，随时可以继续修改。' : '工作记录已保存，等待核对。';
    changed('filters', $('wsFilters'), [filter, counts], () => {
      $('wsFilters').replaceChildren();
      for (const [key, label] of [['all', '全部'], ['attention', '需要我'], ['active', '进行中'], ['completed', '已完成']]) {
        const control = button(`${label} ${counts[key]}`, () => { filter = key; renderOverview(); }, `filter:${key}`, `ws-filter${key === 'attention' && counts.attention ? ' has-attention' : ''}`);
        control.setAttribute('aria-pressed', String(filter === key)); $('wsFilters').append(control);
      }
    });
    const searchQuery = $('wsSearch').value.trim(), hasFilter = !!searchQuery || !!activeScope;
    $('wsFilterMenu').classList.toggle('is-active', hasFilter);
    $('wsFilterMenuSummary').textContent = hasFilter ? '查找与筛选 · 已筛选' : '查找与筛选';
    $('wsClearFilter').hidden = !hasFilter;
    const subset = all.filter(work => filter === 'all' || filter === 'attention' && needsAttention(work) || filter === 'active' && ['accepted', 'running'].includes(work.status) || filter === 'completed' && workState(work).complete);
    const works = workspaceGroups(subset, $('wsSearch').value);
    const byQueue = filter === 'active' && queued && new Set(works.map(work => work.scopeKey)).size === 1;
    if (byQueue) {
      const order = work => work.queue?.running ? 0 : work.queue?.position || Infinity;
      works.sort((a, b) => order(a) - order(b));
    }
    $('wsListStatus').textContent = !list ? '正在读取工作…' : `${works.length} 项工作${byQueue ? ' · 按项目队列排列' : ''}${list.works.length >= 200 ? ' · 最近记录' : ''}`;
    $('wsConnectCloud').hidden = !list || all.length > 0;
    changed('work-list', $('wsWorkList'), [works, devices, filter, activeScope], () => {
      const target = $('wsWorkList'); target.replaceChildren();
      if (!works.length) return empty(target, !list ? '正在读取工作记录…' : all.length ? '这里暂时没有符合条件的工作。' : '写下目标并核对完成条件。云助手已交办的工作也会直接出现在这里。');
      for (const work of works) {
        const attention = needsAttention(work), running = work.tasks.some(task => task.status === 'running');
        const row = node('article', '', `ws-work-card${attention ? ' is-attention' : ''}`), copy = node('div', '', 'ws-work-copy'), state = workState(work), artifacts = workArtifacts(work), decisions = pendingWorkDecisions(work);
        const heading = node('div', '', 'ws-card-head');
        heading.append(node('h3', work.title), node('span', state.label, `ws-card-badge is-${state.tone}${running ? ' is-running' : ''}`));
        copy.append(heading, node('p', decisions.length ? `${decisions.length} 项决定待确认` : artifacts.length ? `${artifacts[0].title}${artifacts[0].revision < work.revision ? ' · 新要求已保存，上一版仍可查看' : ' · 成果可查看'}` : state.description, 'ws-card-result'));
        const queue = workspaceQueue(work);
        if (queue && (queue.position || queue.priority !== 'normal')) copy.append(node('p', queue.label, 'ws-queue-label'));
        const last = work.history.at(-1);
        const metaParts = [!activeScope ? labelFor(work.scopeKey) : '', work.revision > 1 ? `第 ${work.revision} 版` : '', last?.text || state.label, timestamp(last?.at || work.updatedAt)].filter(Boolean);
        copy.append(node('p', metaParts.join(' · '), 'ws-card-change'));
        const openWork = () => void openWorkspace(work.id, work.scopeKey, attention);
        const action = button(decisions.length ? '处理决定 →' : artifacts.length ? '查看成果 →' : '查看进展 →', openWork, `open:${work.id}`, 'ws-card-open');
        action.setAttribute('aria-label', `${work.title}，${decisions.length ? '处理决定' : artifacts.length ? '查看成果' : '查看进展'}`);
        row.addEventListener('click', event => {
          if (event.target?.closest?.('button,a,input,select,textarea,summary,label')) return;
          if (typeof window !== 'undefined' && window.getSelection?.()?.toString()) return;
          openWork();
        });
        row.append(copy, action); target.append(row);
      }
    });
  }
  function renderChecks(id, draft, existing = []) {
    const host = $(id), used = new Set(existing.map(item => item.text));
    const lines = [...new Set(draft.acceptance.split(/\r\n?|\n/).map(value => value.trim()).filter(value => value && !used.has(value)))].slice(0, 64);
    // Bind to the actual requirement, not its position: reordering must never transfer a command.
    draft.checks = lines.map(text => draft.checks?.find(item => item.text === text) ?? { text, mode: 'manual' });
    host.closest('details').hidden = !lines.length;
    host.replaceChildren();
    for (const [index, check] of draft.checks.entries()) {
      const group = node('fieldset'), mode = node('select'), fields = node('div');
      group.append(node('legend', check.text), mode, fields); host.append(group);
      mode.setAttribute('aria-label', `第 ${index + 1} 项验收方式`);
      for (const [value, title] of [['manual', '执行检查后由我验收'], ['command', '指定命令成功退出'], ['artifact', '指定文件存在且非空']]) {
        const option = node('option', title); option.value = value; mode.append(option);
      }
      mode.value = check.mode;
      const field = (key, title, placeholder) => {
        const label = node('label', title), input = node('input');
        input.value = check[key] || ''; input.placeholder = placeholder; input.autocomplete = 'off';
        input.addEventListener('input', () => { check[key] = input.value; }); label.append(input); fields.append(label);
      };
      const draw = () => {
        fields.replaceChildren();
        if (check.mode === 'artifact') field('path', '相对文件路径', 'reports/result.html');
        if (check.mode === 'command') {
          field('executable', '命令或已配置的别名', 'npm');
          field('args', '参数（JSON 数组，无参数请留空）', '["run","test"]');
          fields.append(node('p', '这里只指定验收标准，不授予执行权限。', 'ws-field-hint'));
        }
      };
      mode.addEventListener('change', () => { check.mode = mode.value; draw(); }); draw();
    }
  }
  function renderBudgetPreview(draft) {
    const { steps, limit, error } = workspaceStartBudget(draft);
    $('wsBudgetPreview').textContent = `${draft.economy ? '精简协作' : '协作与额度'} · 至少 ${steps.length} 次执行${limit ? ` · 上限 ${limit} 次` : ''}`;
    $('wsBudgetSteps').textContent = steps.join(' → ') + (draft.recheckFixes ? '。若有阻断问题，另计一次修复及每位提出问题的复核者各一次复验。' : '');
    status('wsBudgetWarning', error, !!error);
  }
  function renderStart() {
    const draft = startDraft(), confirm = draft.step === 2;
    if (startRenderedScope !== activeScope) {
      $('wsGoal').value = draft.goal; $('wsPlan').value = draft.plan; $('wsAcceptance').value = draft.acceptance; $('wsConstraints').value = draft.constraints;
      $('wsMaxRuns').value = draft.maxRuns ?? '';
      renderChecks('wsStartChecks', draft);
      $('wsAllowFileWrites').checked = draft.allowFileWrites; $('wsAllowDeclaredChecks').checked = draft.allowDeclaredChecks;
      startRenderedScope = activeScope;
    }
    $('wsStartGoalStep').hidden = confirm; $('wsStartConfirmStep').hidden = !confirm; $('wsStartPrevious').hidden = !confirm;
    $('wsStartStep').textContent = `开始工作 · ${confirm ? 2 : 1} / 2`;
    const progressBars = [...($('wsStartProgress')?.children ?? [])];
    if (progressBars[1]) progressBars[1].classList.toggle('is-active', confirm);
    $('wsStartTitle').textContent = confirm ? '核对方案，再开始。' : '这次，要完成什么？';
    $('wsStartDescription').textContent = confirm ? '执行会沿着你认可的方案推进，完成条件会保留验证记录。' : '写下目标，也可以粘贴已经讨论好的完整方案。';
    $('wsGoalReview').textContent = draft.goal;
    const deliveryTags = [
      draft.autoPlan ? '自动分工' : '',
      draft.directDelivery ? '单文件直接交付' : '',
      draft.useProjectLessons ? '参考项目经验' : '',
      draft.reviewHarness ? `独立复核（${draft.reviewHarness}）` : '',
      draft.reviewHarness && draft.recheckFixes ? '修复后复验' : '',
    ].filter(Boolean);
    $('wsDeliverySummary').textContent = `分工、复核与交付方式 · ${deliveryTags.length ? deliveryTags.join(' · ') : '标准单路执行'}`;
    const automation = [draft.allowFileWrites ? '允许在隔离工作目录内修改文件' : '', draft.allowDeclaredChecks ? '自动运行已配置的验证命令' : ''].filter(Boolean);
    $('wsAutomationSummary').hidden = !automation.length; $('wsAutomationSummary').textContent = automation.length ? `本项工作已选择：${automation.join('；')}。` : '';
    $('wsAllowFileWrites').disabled = $('wsAllowDeclaredChecks').disabled = startBusy || !confirm;
    $('wsUseLessons').checked = !!draft.useProjectLessons;
    $('wsUseLessons').disabled = startBusy || !confirm;
    $('wsEconomy').checked = !!draft.economy;
    $('wsRecheckFixes').closest('label').hidden = !draft.reviewHarness;
    $('wsRecheckFixes').checked = !!draft.recheckFixes;
    $('wsRecheckFixes').disabled = !draft.reviewHarness || startBusy || !confirm;
    $('wsStartPriority').value = draft.priority ?? 'normal';
    $('wsStartPriority').disabled = startBusy || !confirm;
    $('wsEconomy').disabled = $('wsMaxRuns').disabled = startBusy || !confirm;
    renderBudgetPreview(draft);
    renderExecution('wsStart', draft, activeScope, startBusy || !confirm);
    if (draft.directDelivery) $('wsAutoPlan').disabled = true;
    const scope = scopeFor(activeScope), device = devices.find(item => item.id === scope?.deviceId);
    $('wsStartContext').textContent = !scope ? '选择目标项目后继续。' : `${labelFor(activeScope)}${!scope.enabled ? ' · 项目已停用，请先检查项目设置。' : device?.online === false ? ' · 设备离线，可保存排队；连接恢复后才会执行。' : ''}${!list?.enabled ? ' · 工作空间执行尚未启用，草稿会保留。' : !list?.configured || !list?.localCli ? ' · 本地执行尚未配置就绪，草稿会保留。' : ''}`;
    status('wsStartStatus', draft.message, draft.error);
    $('wsStartSubmit').disabled = startBusy || !isActive() || confirm && executionFailed;
    $('wsStartSubmit').textContent = startBusy ? '正在保存…' : confirm ? '保存方案并开始' : '下一步 · 核对方案';
    $('wsStartForm').setAttribute('aria-busy', String(startBusy));
    for (const id of ['wsGoal', 'wsPlan', 'wsAcceptance', 'wsConstraints']) $(id).disabled = startBusy || (id === 'wsGoal' ? confirm : !confirm);
    $('wsAcceptance').required = confirm && !draft.autoPlan; $('wsPlan').required = confirm;
    for (const field of $('wsStartChecks').querySelectorAll('fieldset')) field.disabled = startBusy || !confirm;
    $('wsCancelStart').disabled = $('wsStartPrevious').disabled = startBusy;
  }
  function drawPlan(target, work) {
    target.replaceChildren();
    if (work.plan.trim()) target.append(node('p', work.plan, 'ws-intro'));
    if (work.planning?.summary) target.append(node('h4', '自动分工'), node('p', work.planning.summary));
    if (work.planning?.mergedSteps) target.append(node('p', `精简协作：同一写入范围内少了 ${work.planning.mergedSteps} 次实施交接，原要求和验收项保留。`, 'ws-plan-note'));
    const change = work.incremental;
    if (change) target.append(node('p', `基于第 ${change.revision} 版：重做 ${change.affectedTaskIds.length} 个模块，沿用 ${change.reusedTaskIds.length} 个模块的文件。所有完成条件重新验收。`, 'ws-plan-note'));
    const tasks = node('ol');
    for (const task of work.tasks) {
      const row = node('li'), evidence = work.evidence.filter(item => item.revision === work.revision && item.taskId === task.id);
      row.append(node('strong', task.title));
      if (work.delivery?.direct && work.delivery.taskId === task.id) row.append(node('p', '单文件直接交付 · 本次执行须通过全部验收', 'ws-plan-note'));
      const verified = task.status === 'verified' && evidence.some(item => item.passed);
      const dependencies = task.executionDependencies ?? task.dependsOn;
      const waiting = array(dependencies).map(id => work.tasks.find(item => item.id === id)).filter(item => item && item.status !== 'verified');
      const verdict = task.handoff?.review;
      const label = verdict ? verdict.verdict === 'pass' ? '复核通过' : '复核要求修复' : task.status === 'verified' && !verified ? '验证记录待核对' : taskLabels[task.status] || '状态未记录';
      row.append(node('p', `${label}${task.reviewFor ? ` · ${task.harness} 只读` : ''}${waiting.length ? ` · 等待前置部分：${waiting.map(item => item.title).join('、')}` : ''}`, 'ws-plan-note'));
      if (task.route) row.append(node('p', `执行引擎：${task.route.harness} · ${routeExplanation(task.route)}`, 'ws-plan-note'));
      const failover = workspaceFailoverLabel(task.failover);
      if (failover) row.append(node('p', failover, 'ws-plan-note'));
      if (task.writePaths && task.status !== 'reused') {
        row.append(node('p', task.writePaths.length ? `修改范围：${task.writePaths.join('、')}` : '不修改项目文件', 'ws-plan-note'));
        if (task.serializedAfter?.length) row.append(node('p', `写入范围重叠，接续 ${task.serializedAfter.join('、')} 的成果。`, 'ws-plan-note'));
      }
      if (task.handoff) {
        const handoff = node('details'); handoff.append(node('summary', '交接记录'), node('p', task.handoff.summary));
        for (const finding of array(verdict?.findings)) handoff.append(node('p', finding, 'ws-plan-note'));
        row.append(handoff);
      }
      if (task.status === 'stalled') {
        for (const text of workspaceFailureNotes(task)) row.append(node('p', text, 'ws-plan-note'));
      } else if (task.status === 'blocked' && task.resumeCondition) row.append(node('p', `继续条件：${task.resumeCondition}`, 'ws-plan-note'));
      tasks.append(row);
    }
    if (tasks.children.length) target.append(tasks);
  }
  function renderReviewQuality(work) {
    const quality = workspaceReviewQuality(work), panel = $('wsReviewQuality'), target = $('wsReviewFindings');
    panel.hidden = !quality;
    if (!quality) { panel.open = false; target.replaceChildren(); signatures.delete('review-quality'); return; }
    const key = `${work.id}:${work.revision}`;
    if (panel.dataset.source !== key) { panel.dataset.source = key; panel.open = false; }
    $('wsReviewScore').textContent = quality.title;
    $('wsReviewNote').textContent = quality.required ? '按当前修复快照中有文件证据且通过复验的问题计数。只反映阻断项处理进度，不代替最终验收。'
      : '修复模块会重新执行原检查，但未安排独立复验。';
    changed('review-quality', target, [key, quality.findings], () => target.replaceChildren(...quality.findings.map((finding, index) => {
      const row = node('article', '', 'ws-finding');
      row.append(node('strong', `${index + 1}. ${finding.title} · ${finding.status}`), node('p', finding.text),
        node('p', `复核引擎：${finding.reviewer}`, 'ws-muted'));
      if (finding.proof) row.append(node('p', `文件证据：${finding.proof.path}\n${finding.proof.summary}`, 'ws-muted'));
      return row;
    })));
  }
  function renderEvidence(work) {
    renderReviewQuality(work);
    const conditions = workConditions(work), passed = conditions.filter(item => item.state === 'passed').length;
    $('wsAcceptanceCount').textContent = `${passed} / ${conditions.length} 已验证`;
    $('wsEvidenceNote').textContent = `只以第 ${work.revision} 版最终成果的验证记录核对条件，阶段记录保留供查阅。`;
    changed('conditions', $('wsAcceptanceList'), [work.id, work.revision, conditions, work.artifacts], () => {
      const target = $('wsAcceptanceList'); target.replaceChildren();
      if (!conditions.length) return empty(target, '此工作没有可核对的完成条件。');
      for (const condition of conditions) {
        const row = node('article', '', 'ws-criterion'), heading = node('div', '', 'ws-criterion-title');
        const check = node('span', condition.state === 'passed' ? '✓' : condition.state === 'failed' ? '×' : '·', `ws-check is-${condition.state}`); check.setAttribute('aria-label', ({ passed: '已验证通过', failed: '验证未通过', pending: '尚未验证' })[condition.state]);
        heading.append(check, node('span', condition.text)); row.append(heading);
        row.append(node('p', condition.command ? `指定命令：${JSON.stringify([condition.command.executable, ...array(condition.command.args)])}`
          : condition.artifactPath ? `指定非空文件：${condition.artifactPath}` : condition.confirmed ? '操作者已核对本次成果' : condition.state === 'passed' ? '历史验证记录' : '交付时由操作者验收', 'ws-evidence'));
        if (!condition.evidence.length) row.append(node('p', '尚无此版验证证据', 'ws-evidence'));
        for (const evidence of condition.evidence) {
          const final = condition.finalEvidence.includes(evidence), passed = final && workEvidenceMatches(condition, evidence);
          const label = final ? passed ? '最终成果验证通过' : evidence.passed ? '最终验证待核对' : '最终验证未通过' : evidence.passed ? '阶段验证记录' : '阶段验证未通过';
          const disclosure = node('details', '', 'ws-evidence'); disclosure.append(node('summary', `${label} · ${evidence.summary}`));
          disclosure.append(node('p', `第 ${evidence.revision} 版 · ${timestamp(evidence.createdAt)}`));
          if (evidence.command) {
            const command = evidence.command;
            disclosure.append(node('pre', [command.executable, ...array(command.args)].map(value => JSON.stringify(value)).join(' '), 'ws-evidence-command'));
            disclosure.append(node('p', `退出码：${command.exitCode ?? '未返回'}`));
            if (command.output) disclosure.append(node('pre', command.output, 'ws-evidence-command'));
          }
          if (evidence.path) disclosure.append(node('p', `文件：${evidence.path}`));
          const artifact = work.artifacts.find(item => item.revision === evidence.revision && item.sha256 === evidence.sha256 && item.path === evidence.path);
          if (artifact) disclosure.append(button('查看对应成果', () => selectArtifact(artifact.id, true), `evidence:${evidence.id}`, 'ws-button ws-quiet'));
          if (evidence.sha256) disclosure.append(node('p', `SHA-256 ${evidence.sha256}`, 'ws-evidence-digest'));
          row.append(disclosure);
        }
        target.append(row);
      }
    }, true);
  }
  function currentArtifact(work = activeWork()) { return workArtifacts(work).find(item => item.id === selectedArtifactId); }
  function selectArtifact(id, focus = false) {
    if (!activeWork()?.artifacts.some(item => item.id === id)) return;
    selectedArtifactId = id; artifactPinned = true; cancelArtifactSelection(); selectedRegion = undefined; renderDetail();
    if (focus) { closeContext(false); $('wsArtifactHeading').tabIndex = -1; $('wsArtifactHeading').focus({ preventScroll: true }); }
  }
  function drawArtifactSelection() {
    const surface = $('wsPreviewSurface'); if (!surface) return;
    $('wsSelectionMarker')?.remove();
    const region = selectionMode?.region ?? (selectedRegion?.artifactId === selectedArtifactId ? selectedRegion.region : undefined);
    if (!region) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'wsSelectionMarker'; svg.setAttribute('class', 'ws-selection-marker'); svg.setAttribute('viewBox', '0 0 1000 1000'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
    const shape = (tag, attrs) => { const item = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value)); item.setAttribute('vector-effect', 'non-scaling-stroke'); svg.append(item); };
    if (region.width > 0 && region.height > 0) shape('rect', { x: region.x * 1000, y: region.y * 1000, width: region.width * 1000, height: region.height * 1000, rx: 4 });
    else {
      shape('circle', { cx: region.x * 1000, cy: region.y * 1000, r: 18 });
      shape('path', { d: `M${region.x * 1000 - 30} ${region.y * 1000}h60M${region.x * 1000} ${region.y * 1000 - 30}v60` });
    }
    surface.append(svg);
  }
  function cancelArtifactSelection(restoreFocus = false) {
    selectionMode = undefined; $('wsSelectionOverlay')?.remove();
    $('wsSelectLocation')?.setAttribute('aria-pressed', 'false');
    if ($('wsSelectLocation')) $('wsSelectLocation').textContent = '在成果上选取位置';
    if ($('wsSelectionHelp')) $('wsSelectionHelp').textContent = selectedRegion ? '选中的位置已带入修改要求。可以补充描述，也可重新选取。' : '选取位置后，可以描述这一处需要怎样修改。也可直接填写位置。';
    drawArtifactSelection();
    if (restoreFocus) $('wsSelectLocation')?.focus({ preventScroll: true });
  }
  function toggleArtifactSelection() {
    if (selectionMode) { cancelArtifactSelection(true); return; }
    const artifact = currentArtifact(), surface = $('wsPreviewSurface');
    if (!artifact || !surface || !canWrite(activeWork().scopeKey)) return;
    if (actionItems(activeWork()).length) return;
    if (!revisionDraft(activeWork().id).open) openRevision(artifact.id);
    artifactPinned = true;
    selectionMode = { artifactId: artifact.id, region: { x: .5, y: .5, width: 0, height: 0 } };
    const overlay = node('button', '', 'ws-selection-overlay'); overlay.type = 'button'; overlay.id = 'wsSelectionOverlay';
    overlay.setAttribute('aria-label', '在成果上选择修改位置。点击或拖动选取区域；方向键移动位置，Enter 确认，Escape 取消。'); overlay.setAttribute('aria-describedby', 'wsSelectionHelp');
    const point = event => {
      const target = surface.querySelector('iframe,img') || surface;
      const box = target.getBoundingClientRect(), clamp = value => Math.max(0, Math.min(1, value));
      return { x: Number.isFinite(event.clientX) && box.width ? clamp((event.clientX - box.left) / box.width) : .5, y: Number.isFinite(event.clientY) && box.height ? clamp((event.clientY - box.top) / box.height) : .5 };
    };
    const choose = () => {
      if (!selectionMode || selectionMode.artifactId !== currentArtifact()?.id || !canWrite(activeWork().scopeKey)) return;
      const region = { ...selectionMode.region }, box = (surface.querySelector('iframe,img') || surface).getBoundingClientRect();
      try {
        const location = `第 ${artifact.revision} 版成果，${artifactSelectionLocation(region, box)}`;
        selectedRegion = { artifactId: artifact.id, region }; cancelArtifactSelection(); openRevision(artifact.id, location);
      } catch (error) { $('wsSelectionHelp').textContent = error.message; }
    };
    const drag = event => {
      if (!selectionMode?.start) return;
      const current = point(event), start = selectionMode.start;
      selectionMode.region = { x: Math.min(start.x, current.x), y: Math.min(start.y, current.y), width: Math.abs(current.x - start.x), height: Math.abs(current.y - start.y) }; drawArtifactSelection();
    };
    overlay.addEventListener('pointerdown', event => {
      if (!selectionMode || event.isPrimary === false || event.button > 0) return;
      event.preventDefault(); overlay.focus(); overlay.setPointerCapture?.(event.pointerId);
      selectionMode.start = point(event); selectionMode.region = { ...selectionMode.start, width: 0, height: 0 }; drawArtifactSelection();
    });
    overlay.addEventListener('pointermove', drag);
    overlay.addEventListener('pointerup', event => { if (!selectionMode?.start) return; event.preventDefault(); drag(event); choose(); });
    overlay.addEventListener('pointercancel', () => cancelArtifactSelection(true));
    overlay.addEventListener('click', event => { if (!selectionMode) return; selectionMode.region = { ...point(event), width: 0, height: 0 }; drawArtifactSelection(); choose(); });
    overlay.addEventListener('keydown', event => {
      if (!selectionMode) return;
      const movement = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (movement) {
        event.preventDefault(); const step = event.shiftKey ? .01 : .05, region = selectionMode.region;
        selectionMode.region = { x: Math.max(0, Math.min(1, region.x + movement[0] * step)), y: Math.max(0, Math.min(1, region.y + movement[1] * step)), width: 0, height: 0 }; drawArtifactSelection();
        $('wsSelectionHelp').textContent = `已移到横向 ${Math.round(selectionMode.region.x * 100)}%、纵向 ${Math.round(selectionMode.region.y * 100)}%。Enter 确认，Escape 取消。`;
      } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); }
    });
    surface.append(overlay); $('wsSelectLocation').setAttribute('aria-pressed', 'true'); $('wsSelectLocation').textContent = '取消选取';
    $('wsSelectionHelp').textContent = '在预览上点击或拖动选择区域。方向键移动位置，Enter 确认，Escape 取消。'; drawArtifactSelection(); overlay.focus({ preventScroll: true });
  }
  function renderArtifact(work) {
    const artifacts = workArtifacts(work), latest = artifacts[0];
    if (!artifactPinned || !artifacts.some(item => item.id === selectedArtifactId)) selectedArtifactId = latest?.id ?? '';
    const artifact = currentArtifact(work);
    $('wsArtifactPanel').hidden = !artifact; $('wsBeforeArtifact').hidden = !!artifact;
    if (!artifact) {
      $('wsBeforeTitle').textContent = work.status === 'budget_exhausted' ? '执行已暂停，现场已保存' : work.tasks.some(task => task.status === 'running') ? '正在按已保存的方案推进' : work.status === 'stalled' ? '等待一条继续的线索' : work.status === 'blocked' ? '有一项操作需要你确认' : '目标与方案已保存';
      const running = work.tasks.filter(task => task.status === 'running');
      $('wsBeforeDescription').textContent = running.length ? `${running.map(task => task.title).join('、')}${running.length > 1 ? '正在同时执行。' : '正在执行。'}` : workState(work).description;
      $('wsArtifactActions').replaceChildren();
      $('wsArtifactQuickOpen').hidden = true;
      return;
    }
    changed('artifact-options', $('wsArtifactSelect'), artifacts.map(item => [item.id, item.title, item.revision]), () => {
      const select = $('wsArtifactSelect'); select.replaceChildren();
      for (const item of artifacts) { const option = node('option', `成果 · 第 ${item.revision} 版 · ${item.title}`); option.value = item.id; select.append(option); }
    });
    $('wsArtifactSelect').value = artifact.id;
    $('wsArtifactSelect').hidden = artifacts.length < 2;
    $('wsArtifactHeading').textContent = artifact.title;
    $('wsArtifactQuickOpen').href = artifactContentUrl(work.id, artifact.id);
    $('wsArtifactQuickOpen').hidden = false;
    $('wsArtifactMeta').textContent = `成果第 ${artifact.revision} 版 · ${timestamp(artifact.createdAt)}\n文件：${artifact.path}\n大小：${Number.isFinite(artifact.bytes) ? `${artifact.bytes.toLocaleString('zh-CN')} 字节` : '未记录'}\nSHA-256：${artifact.sha256}`;
    changed('artifact-content', $('wsArtifactContent'), [artifact.id, artifact.mediaType, artifact.sha256], () => {
      cancelArtifactSelection(); selectedRegion = undefined;
      const content = $('wsArtifactContent'), url = artifactContentUrl(work.id, artifact.id); content.replaceChildren();
      $('wsArtifactActions').replaceChildren(link('打开所选成果 ↗', url), link('下载所选成果', url, workText(artifact.path).split('/').at(-1) || `artifact-${artifact.id}`));
      const surface = node('div', '', 'ws-preview-surface'); surface.id = 'wsPreviewSurface'; content.append(surface);
      if (artifact.mediaType.startsWith('image/')) {
        const image = node('img', '', 'ws-artifact-image'); image.src = url; image.alt = artifact.title;
        image.addEventListener('error', () => { if (currentArtifact()?.id === artifact.id) artifactUnavailable(content, artifact); }); surface.append(image);
      } else {
        const frame = node('iframe', '', 'ws-artifact-frame');
        frame.title = `成果预览：${artifact.title} · 第 ${artifact.revision} 版`;
        frame.setAttribute('sandbox', artifact.mediaType === 'text/html' ? 'allow-scripts' : '');
        frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'");
        frame.referrerPolicy = 'no-referrer'; frame.src = url;
        frame.addEventListener('error', () => { if (currentArtifact()?.id === artifact.id) artifactUnavailable(content, artifact); });
        surface.append(frame);
      }
    });
    if (selectionMode && !canWrite(work.scopeKey)) cancelArtifactSelection();
  }
  function artifactUnavailable(target, artifact) {
    cancelArtifactSelection();
    const state = node('div', '', 'ws-artifact-unavailable'); state.append(node('strong', '暂时无法显示这份成果'), node('p', '成果记录仍然保留。可重新预览，或打开、下载后查看。'), button('重新预览', () => { signatures.delete('artifact-content'); renderDetail(); }, `preview-retry:${artifact.id}`)); target.replaceChildren(state);
  }
  function setContextTab(tab, focus = false) {
    contextTab = ['plan', 'evidence', 'collaboration', 'activity'].includes(tab) ? tab : 'plan';
    for (const control of $('wsContextTabs').querySelectorAll('[data-ws-tab]')) {
      const selected = control.dataset.wsTab === contextTab;
      control.setAttribute('aria-selected', String(selected)); control.tabIndex = selected ? 0 : -1;
      $(control.getAttribute('aria-controls')).hidden = !selected;
      if (selected && focus) control.focus({ preventScroll: true });
    }
    if (contextTab === 'collaboration') renderCollaboration();
  }
  function openContext(tab = contextTab) {
    if (!activeWork()) return;
    const drawer = $('wsContextDrawer');
    if (!drawer.open) { contextOpener = document.activeElement; drawer.showModal(); }
    setContextTab(tab, true);
  }
  function closeContext(restoreFocus = true) {
    const drawer = $('wsContextDrawer'); if (!drawer?.open) return;
    const opener = contextOpener; contextOpener = undefined; drawer.close();
    if (restoreFocus && visible) (opener && root.contains(opener) && !opener.disabled ? opener : $('wsOpenContext')).focus({ preventScroll: true });
  }
  const increaseKey = work => `${work.id}:${work.revision}:${work.preferences.maxRuns}:${work.usage.runs}`;
  function renderRunBudget(work) {
    const target = $('wsRunBudget'), used = work.usage?.runs, limit = work.preferences?.maxRuns, budget = work.runBudget;
    const panel = $('wsIncreaseBudget'), input = $('wsIncreaseLimit');
    panel.hidden = true; status('wsIncreaseStatus');
    target.hidden = !Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 1;
    if (target.hidden) return;
    const remaining = Math.max(0, limit - used);
    const summary = `${work.preferences.economy ? '精简协作 · ' : ''}累计已用 ${used} / ${limit} 次 · 剩余 ${remaining} 次`;
    const notes = ['各版共用，不等于模型调用次数。'];
    if (budget?.remaining === remaining && Number.isSafeInteger(budget.required) && budget.required >= 0 && budget.required > 0) {
      notes.push(`完成本版至少还需 ${budget.required} 次新执行。`);
      if (remaining < budget.required) notes.push('剩余额度不足，不能跳过必要步骤。');
      else if (budget.concurrency < work.preferences.maxConcurrentTasks) notes.push(`当前并行上限收紧为 ${budget.concurrency}。`);
    }
    if (work.planning?.mergedSteps) notes.push(`自动分工已合并 ${work.planning.mergedSteps} 个连续步骤。`);
    if (work.status === 'completed' && !remaining) notes.push('追加新要求前请先核对总额度。');
    if (['completed', 'budget_exhausted'].includes(work.status) && budget?.remaining === remaining && Number.isSafeInteger(budget.required) && budget.required >= 0) {
      const minimum = Math.max(limit + 1, used + budget.required);
      if (work.preferences.maxWallTimeMs - work.usage.wallTimeMs < 1000) notes.push('执行时长不足，增加次数无法继续。');
      else if (limit >= 100) notes.push('已达到 100 次执行上限。');
      else if (minimum > 100) notes.push('所需总次数超过 100，不能继续增加。');
      else {
        const key = increaseKey(work);
        if (!increaseDrafts.has(key)) increaseDrafts.set(key, { value: '', busy: false, message: '' });
        const draft = increaseDrafts.get(key);
        if (panel.dataset.source !== key) {
          panel.dataset.source = key; panel.open = false; input.value = draft.value;
        }
        panel.hidden = false; input.min = String(minimum);
        $('wsIncreaseNote').textContent = `请输入 ${minimum} 至 100 之间的整数。` + (work.status === 'completed'
          ? '只为后续修改预留次数，不重跑已交付的工作。' : '确认后，未开始的步骤可能立即执行；暂停的操作仍需核对，不会自动重试。');
        $('wsIncreaseSubmit').textContent = work.status === 'completed' ? '确认增加额度' : '增加额度并继续待执行步骤';
        input.disabled = $('wsIncreaseSubmit').disabled = draft.busy || !canWrite(work.scopeKey);
        status('wsIncreaseStatus', draft.message, draft.error);
      }
    }
    changed('run-budget', target, [summary, notes], () => target.replaceChildren(node('strong', summary), node('p', notes.join(''), 'ws-muted')));
  }
  async function increaseBudget(event) {
    event.preventDefault();
    const work = activeWork(), panel = $('wsIncreaseBudget'), key = panel.dataset.source, draft = increaseDrafts.get(key);
    if (!work || panel.hidden || !draft || draft.busy || key !== increaseKey(work) || !canWrite(work.scopeKey)) return;
    const channel = `budget:${key}`;
    try {
      const body = requests.prepare(channel, workspaceIncreaseInput(draft.value, work));
      draft.busy = true; draft.error = false; draft.message = '正在核对并保存额度…'; renderRunBudget(work);
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/budget`, body), work);
      if (next.revision !== work.revision || next.preferences?.maxRuns !== body.maxRuns) throw new Error('额度变更尚未确认，请重新读取工作。');
      mutation++; requests.complete(channel); increaseDrafts.delete(key);
      const saved = adopt(next);
      if (selectedId === work.id) { detail = { ...detail, work: saved }; renderDetail(); notify('已更新这项工作的执行总额度。'); }
      await refresh(true).catch(() => {});
    } catch (error) {
      requests.reject(channel, error); draft.message = workspaceErrorMessage(error); draft.error = true;
      if (error.status === 409) void refresh(true).catch(() => {});
    } finally {
      draft.busy = false;
      if (selectedId === work.id) renderCollaboration();
    }
  }
  const priorityKey = work => `${work.id}:${work.revision}`;
  function renderQueue(work) {
    const panel = $('wsQueue'), queue = workspaceQueue(work);
    panel.hidden = !queue;
    if (!queue) return;
    const key = priorityKey(work);
    if (panel.dataset.source !== key) { panel.dataset.source = key; panel.open = false; }
    const draft = priorityDrafts.get(key);
    const stale = draft && draft.version !== queue.version;
    $('wsQueueSummary').textContent = queue.label;
    $('wsQueueCapacity').textContent = queue.details;
    $('wsPriority').value = stale ? queue.priority : draft?.value ?? queue.priority;
    $('wsPriority').disabled = !!draft?.busy || !canWrite(work.scopeKey);
    $('wsPrioritySave').disabled = $('wsPriority').disabled || !draft || stale || draft.value === queue.priority;
    status('wsPriorityStatus', stale ? '优先级已由其他入口更新，已显示最新设置，请重新选择。' : draft?.message, stale || draft?.error);
  }
  async function submitPriority(event) {
    event.preventDefault();
    const work = activeWork(), queue = workspaceQueue(work);
    if (!queue || !canWrite(work.scopeKey) || $('wsQueue').hidden) return;
    const key = priorityKey(work), draft = priorityDrafts.get(key), channel = `priority:${key}`;
    if (!draft || draft.busy || draft.version !== queue.version || draft.value === queue.priority) return;
    const body = requests.prepare(channel, { priority: draft.value, expectedRevision: work.revision, expectedVersion: queue.version });
    draft.busy = true; draft.error = false; draft.message = '正在调整排队顺序…'; renderQueue(work);
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/priority`, body), work);
      const saved = workspaceQueue(next);
      if (next.revision !== work.revision || !saved || saved.version <= queue.version) throw new Error('排队调整尚未确认，请刷新核对。');
      requests.complete(channel); mutation++;
      const latest = adopt(next);
      priorityDrafts.delete(key);
      if (selectedId === work.id) { detail = { ...detail, work: latest }; renderDetail(); notify(`排队设置已更新：${saved.label}`); }
      await refresh(true).catch(() => {});
    } catch (error) {
      requests.reject(channel, error); draft.error = true; draft.message = workspaceErrorMessage(error);
      if (error.status === 409) void refresh(true).catch(() => {});
    } finally {
      draft.busy = false;
      if (selectedId === work.id) renderCollaboration();
    }
  }
  function renderCollaboration() {
    if (!detail || !$('wsContextDrawer').open || contextTab !== 'collaboration') return;
    const { work, observedAt } = detail, stats = workspaceCollaboration(detail);
    const timeline = $('wsTimeline'), usage = $('wsEngineUsage'), cap = work.runBudget?.concurrency ?? work.preferences?.maxConcurrentTasks;
    renderQueue(work); renderRunBudget(work);
    const prefix = [work.id, work.revision].join(':');
    const blocked = stats.rows.filter(row => row.reasons.length).length;
    $('wsCollaborationStatus').textContent = [`第 ${work.revision} 版`, `执行中 ${stats.active}${cap ? ` / ${cap}` : ''}`,
      `峰值并行 ${stats.peak}`, blocked ? `${blocked} 项等待处理` : '', syncFailed || detailFailed ? '上次读取，刷新失败' : observedAt ? `${clock(observedAt)} 更新` : ''].filter(Boolean).join(' · ');
    changed('engine-usage', usage, [prefix, stats.engines, stats.runnerOnly, stats.unmeasured], () => {
      usage.replaceChildren();
      const table = node('table', '', 'ws-engine-table');
      const head = node('thead'), labels = node('tr'), body = node('tbody');
      for (const title of ['引擎', '调用耗时', '输入 / 输出 Token']) {
        const th = node('th', title); th.setAttribute('scope', 'col'); labels.append(th);
      }
      head.append(labels); table.append(head, body);
      for (const group of stats.engines) {
        const tr = node('tr'), name = node('th', group.engine), tokens = node('td');
        name.setAttribute('scope', 'row'); name.append(node('small', `${group.turns} 次调用`));
        const known = group.reported && Number.isSafeInteger(group.inputTokens + group.outputTokens);
        tokens.textContent = known ? `${amount(group.inputTokens)} / ${amount(group.outputTokens)}` : '未上报';
        if (known && group.reported < group.turns) tokens.append(node('small', `仅 ${group.reported}/${group.turns} 次上报`));
        tr.append(name, node('td', duration(group.adapterMs)), tokens); body.append(tr);
      }
      if (stats.engines.length) usage.append(table);
      const notes = [stats.runnerOnly ? `${stats.runnerOnly} 次仅 Runner 处理` : '',
        stats.unmeasured ? `${stats.unmeasured} 次执行未上报计量` : '',
        stats.engines.length ? '仅累计已结束的引擎调用，输入含缓存。' : !stats.unmeasured ? '暂无已结束的引擎调用记录。' : ''].filter(Boolean);
      usage.append(node('p', notes.join(' · '), 'ws-muted'));
    });
    $('wsTimelineNote').textContent = stats.span
      ? `${clock(stats.start)} 起，跨度 ${duration(stats.span)}。色条包含工作树准备与验收，重叠表示并行。`
      : '模块开始执行后显示时间线。';
    changed('collaboration', timeline, [prefix, stats.rows, stats.span], () => {
      const opened = new Set([...timeline.querySelectorAll('details')].filter(item => item.open).map(item => item.dataset.row));
      timeline.replaceChildren();
      for (const row of stats.rows) {
        const key = `${prefix}:${row.id}`, expandable = row.attempts.length > 0;
        const item = node(expandable ? 'details' : 'article', '', 'ws-time-row');
        const header = node(expandable ? 'summary' : 'div', '', 'ws-time-head');
        if (expandable) {
          item.dataset.row = key; item.open = opened.has(key); header.dataset.wsKey = `timeline:${key}`;
        }
        const blocked = row.reasons.length > 0;
        const state = row.verdict === 'changes_requested' ? '要求修复' : row.verdict === 'pass' ? '复核通过'
          : Object.hasOwn(taskLabels, row.status) ? taskLabels[row.status] : '未记录';
        const status = node('span', state, `ws-time-status${blocked ? ' is-waiting' : row.running ? ' is-running' : ''}`);
        header.append(node('strong', row.title), status);
        const meta = [row.engine, expandable ? `${row.attempts.length} 次执行` : '', row.dependencies.length ? `依赖：${row.dependencies.join('、')}` : ''].filter(Boolean);
        if (meta.length) header.append(node('span', meta.join(' · '), 'ws-time-meta'));
        if (expandable && stats.span) header.append(timelineBar(row, stats));
        for (const reason of row.reasons) header.append(node('span', reason, 'ws-time-reason'));
        item.append(header);
        for (const attempt of row.attempts) item.append(attemptLine(attempt));
        timeline.append(item);
      }
    });
  }
  const lessonKey = work => work && `${work.id}:${work.revision}:${work.delivery?.runId || ''}`;
  const lessonKinds = { project: '项目约定', repair: '修复经验', environment: '环境信息' };
  function renderLessons(work) {
    const lessons = work && !syncFailed && !detailFailed && scopeFor(work.scopeKey)?.enabled && detail?.projectLessons;
    const panel = $('wsProjectLessons'), form = $('wsLessonForm'), list = $('wsLessonList'), select = $('wsLessonCheck');
    panel.hidden = !lessons;
    if (!lessons) {
      panel.open = false; form.hidden = true; select.replaceChildren(); list.replaceChildren();
      $('wsLessonNote').value = ''; $('wsLessonsHint').textContent = ''; $('wsLessonsTitle').textContent = '项目经验';
      status('wsLessonStatus'); signatures.delete('lesson-options'); signatures.delete('lesson-list'); return;
    }
    const key = lessonKey(work);
    if (!lessonDrafts.has(key)) lessonDrafts.set(key, { note: '', kind: 'project', conditionId: '', busy: false });
    const draft = lessonDrafts.get(key), disabled = draft.busy || !canWrite(work.scopeKey);
    const checks = work.acceptanceConditions.filter(item => lessons.eligible.includes(item.id));
    const matched = lessons.entries.filter(item => item.selected).length;
    $('wsLessonsTitle').textContent = `项目经验 · ${lessons.entries.length} 条有效${lessons.enabled ? ` · 本次匹配 ${matched} 条` : ''}`;
    $('wsLessonsHint').textContent = (lessons.enabled ? '每个相关模块首次执行时最多参考 3 条，仍须重新验收。' : '本版未启用引用。新建工作时可选择参考这些经验。')
      + (lessons.entries.length ? '停止引用不会撤回已发送的内容。' : '')
      + (!checks.length ? '只有最终交付中已验证的指定文件或命令可以关联新经验。' : '');
    form.hidden = !checks.length;
    if (!lessons.eligible.includes(draft.conditionId)) draft.conditionId = checks.length === 1 ? checks[0].id : '';
    changed('lesson-options', select, [key, checks], () => {
      select.replaceChildren();
      if (checks.length > 1) { const placeholder = node('option', '选择与经验对应的检查'); placeholder.value = ''; select.append(placeholder); }
      for (const check of checks) {
        const option = node('option', `${check.id} · ${check.text}`); option.value = check.id; select.append(option);
      }
    });
    select.value = draft.conditionId; $('wsLessonKind').value = draft.kind;
    if ($('wsLessonNote').value !== draft.note) $('wsLessonNote').value = draft.note;
    for (const id of ['wsLessonCheck', 'wsLessonKind', 'wsLessonNote', 'wsLessonSave']) $(id).disabled = disabled || form.hidden;
    status('wsLessonStatus', draft.message, draft.error);
    changed('lesson-list', list, [key, lessons.entries, disabled], () => list.replaceChildren(...lessons.entries.map(entry => {
      const row = node('article', '', 'ws-lesson');
      const stop = button('停止引用', () => changeLesson(key, entry.id), `lesson-revoke:${entry.id}`, 'ws-button ws-quiet');
      stop.disabled = disabled;
      row.append(node('strong', lessonKinds[entry.kind] + (entry.selected ? ' · 本次匹配' : '')), node('p', entry.note),
        node('p', `${entry.sourceTitle} · 第 ${entry.revision} 版 · ${entry.conditionId} · ${new Date(entry.expiresAt).toLocaleDateString('zh-CN')} 到期`, 'ws-muted'));
      if (entry.sourceId !== work.id) row.append(button('查看来源', () => openWorkspace(entry.sourceId, work.scopeKey), `lesson-source:${entry.id}`, 'ws-button ws-quiet'));
      row.append(stop);
      return row;
    })));
  }
  async function changeLesson(key, revokeId) {
    const work = activeWork(), draft = lessonDrafts.get(key);
    if (!draft || draft.busy || key !== lessonKey(work) || !detail?.projectLessons || !canWrite(work.scopeKey)) return;
    const channel = `lesson:${key}`, path = `/api/workspaces/${encodeURIComponent(work.id)}/lessons`;
    draft.busy = true; draft.error = false; draft.message = revokeId ? '正在停止引用…' : '正在保存经验…'; renderLessons(work);
    try {
      const body = revokeId ? {} : requests.prepare(channel, workspaceLessonInput(draft, detail));
      const receipt = await api(revokeId ? `${path}/${encodeURIComponent(revokeId)}/revoke` : path, body);
      if (receipt?.id !== (revokeId || body.requestKey) || typeof receipt.active !== 'boolean' || revokeId && receipt.active) throw new Error('操作结果尚未确认，请刷新后核对。');
      mutation++;
      if (!revokeId) { requests.complete(channel); draft.note = ''; }
      draft.message = receipt.active ? '经验已保存，供后续工作选择引用。' : '该经验已停止引用，已发送的内容不受影响。';
      await refresh(true).catch(() => {});
    } catch (error) {
      if (!revokeId) requests.reject(channel, error);
      draft.message = workspaceErrorMessage(error); draft.error = true;
      if (error.status === 409 || error.status === 404) void refresh(true).catch(() => {});
    } finally {
      draft.busy = false;
      if (key === lessonKey(activeWork())) renderLessons(activeWork());
    }
  }
  function renderContext(work) {
    renderCollaboration();
    renderEvidence(work);
    renderLessons(work);
    changed('saved-plan', $('wsSavedPlan'), [work.id, work.plan, work.planning, work.incremental, work.tasks, work.evidence], () => drawPlan($('wsSavedPlan'), work));
    changed('constraints', $('wsSavedConstraints'), [work.id, work.constraints, work.materials, work.decisions, work.preferences?.automation], () => {
      const target = $('wsSavedConstraints'); target.replaceChildren();
      const automation = work.preferences?.automation;
      if (automation?.allowFileWrites || automation?.allowDeclaredChecks) target.append(node('h4', '本项工作的自动化设置'), node('p', [automation.allowFileWrites ? '允许在隔离工作目录内修改文件' : '', automation.allowDeclaredChecks ? '自动运行已配置的验证命令' : ''].filter(Boolean).join('；'), 'ws-muted'));
      if (work.constraints.length) { target.append(node('h4', '约束')); const ul = node('ul', '', 'ws-constraints'); for (const text of work.constraints) ul.append(node('li', text)); target.append(ul); }
      for (const decision of work.decisions.filter(item => item.answer)) { const saved = node('details', '', 'ws-saved-decision'); saved.append(node('summary', `已作决定 · 第 ${decision.revision} 版`), node('p', decision.question), node('p', decision.answer)); target.append(saved); }
      for (const material of array(work.materials)) { const saved = node('details', '', 'ws-saved-decision'); saved.append(node('summary', material.title), node('p', material.content)); target.append(saved); }
    }, true);
    $('wsRevisionHistorySection').hidden = !work.revisions.length;
    changed('versions', $('wsVersions'), [work.id, work.revisions, detail?.revisionPlans], () => {
      $('wsVersions').replaceChildren();
      for (const revision of [...work.revisions].reverse()) {
        const row = node('article', '', 'ws-version'); row.append(node('strong', `第 ${revision.number} 版${revision.number === work.revision ? ' · 当前要求' : ''}`), node('p', revision.request), node('p', `${sourceLabel(revision.source)} · ${timestamp(revision.createdAt)}`));
        if (revision.locator?.location) row.append(node('p', `修改位置：${revision.locator.location}`));
        const saved = array(detail?.revisionPlans).find(item => item.revision === revision.number)?.plan;
        if (saved) {
          const full = node('details'); full.append(node('summary', '本版方案与完成条件'), node('p', saved.plan));
          if (saved.generatedPlan) full.append(node('p', `自动分工：${saved.generatedPlan.summary}`), node('p', saved.generatedPlan.modules.map(item => item.title).join('、')));
          const conditions = node('ul'); for (const condition of saved.acceptanceConditions) conditions.append(node('li', condition.text)); full.append(conditions);
          if (saved.constraints.length) full.append(node('p', `约束：${saved.constraints.join('；')}`)); row.append(full);
        }
        $('wsVersions').append(row);
      }
    }, true);
    $('wsHistoryCount').textContent = `${work.history.length} 条`;
    changed('retained-drafts', $('wsRetainedDecisionDrafts'), [work.id, work.decisions, [...decisionDrafts.values()].filter(draft => draft.workId === work.id && (draft.answer || draft.choice))], () => {
      const target = $('wsRetainedDecisionDrafts'); target.replaceChildren();
      for (const decision of work.decisions.filter(item => item.answer || item.revision !== work.revision)) {
        const draft = decisionDrafts.get(`${work.id}:${decision.id}`); if (!draft?.answer.trim() && !draft?.choice) continue;
        const answer = [draft.choice, draft.answer].filter(Boolean).join('\n');
        const retained = node('details', '', 'ws-saved-decision'); retained.append(node('summary', '保留的回答草稿'), node('p', decision.question), node('p', answer), button('把草稿作为新要求', () => { closeContext(false); if (!openRevision(decision.locator?.artifactId, decision.locator?.location)) { focusCurrentAction(); return; } const revision = revisionDraft(work.id); if (!revision.text) revision.text = `${decision.question}\n我的要求：${answer}`; $('wsRevisionText').value = revision.text; $('wsRevisionText').focus(); }, `decision-revise:${decision.id}`)); target.append(retained);
      }
    });
    changed('activity', $('wsActivity'), [work.id, work.history], () => {
      const target = $('wsActivity'); target.replaceChildren();
      if (!work.history.length) { target.append(node('p', '尚无活动记录。')); return; }
      for (const entry of [...work.history].reverse()) {
        const row = node('article', '', 'ws-activity-item'), time = node('time', timestamp(entry.at));
        if (workTime(entry.at)) time.dateTime = new Date(entry.at).toISOString();
        const body = node('div'); body.append(node('p', entry.text), node('small', `${sourceLabel(entry.source)} · 第 ${entry.revision} 版`)); row.append(time, body); target.append(row);
      }
    });
  }
  function decisionDraft(work, decision) {
    const key = `${work.id}:${decision.id}`;
    if (!decisionDrafts.has(key)) decisionDrafts.set(key, { workId: work.id, id: decision.id, question: decision.question, choice: '', answer: '', message: '', error: false, busy: false, baseRevision: work.revision });
    return decisionDrafts.get(key);
  }
  function decisionCard(work, decision) {
    const draft = decisionDraft(work, decision), stale = decision.revision !== work.revision || !!decision.answer;
    const card = node('article', '', 'ws-decision'); card.dataset.wsDecision = decision.id;
    if (stale) card.append(node('p', '回答草稿已保留', 'ws-decision-kicker'));
    card.append(node('h4', decision.question));
    if (decision.acceptance) {
      const candidate = decision.acceptance, list = node('ul'), links = node('div', '', 'ws-location-list');
      for (const condition of work.acceptanceConditions.filter(item => candidate.conditionIds.includes(item.id))) list.append(node('li', condition.text));
      for (const artifact of candidate.artifacts) links.append(link(`核对候选成果：${artifact.path} ↗`, artifactContentUrl(work.id, artifact.id)));
      card.append(list, links);
      for (const item of work.evidence.filter(item => item.runId === candidate.runId && item.treeOid === candidate.treeOid && item.manifestDigest === candidate.manifestDigest)) {
        const details = node('details', '', 'ws-evidence');
        details.append(node('summary', `${item.passed ? '通过' : '未通过'} · ${item.summary}`));
        if (item.command) details.append(node('pre', `${JSON.stringify([item.command.executable, ...item.command.args])}\n退出码：${item.command.exitCode}\n${item.command.output}`, 'ws-evidence-command'));
        else details.append(node('p', `文件：${item.path}`));
        card.append(details);
      }
    }
    const affected = work.tasks.filter(task => array(decision.taskIds).includes(task.id)).map(task => task.title);
    if (affected.length) card.append(node('p', `影响：${affected.join('、')}`, 'ws-decision-context'));
    if (decision.locator?.location) card.append(node('p', `对应位置：${decision.locator.location}`, 'ws-decision-location'));
    if (decision.locator?.artifactId && decision.locator.artifactId !== selectedArtifactId && work.artifacts.some(item => item.id === decision.locator.artifactId)) card.append(button('查看对应成果', () => selectArtifact(decision.locator.artifactId, true), `decision-artifact:${decision.id}`, 'ws-button ws-quiet'));
    if (stale) card.append(node('p', decision.answer ? `已保存的决定：${decision.answer}` : `当前要求已更新到第 ${work.revision} 版。`, 'ws-decision-context'));
    const form = node('form'), options = node('div', '', 'ws-location-list');
    for (const option of array(decision.options)) {
      const choice = button(option, () => { draft.choice = option; updateChoices(); }, `decision-choice:${decision.id}:${option}`, 'ws-button ws-option'); choice.setAttribute('aria-pressed', String(draft.choice === option)); choice.disabled = stale || draft.busy || !canWrite(work.scopeKey); options.append(choice);
    }
    const label = node('label', array(decision.options).length ? '补充说明或其他决定（可选）' : '你的决定'), answer = node('textarea'); answer.id = `wsDecision-${decision.id}`; label.setAttribute('for', answer.id); answer.value = draft.answer; answer.rows = 2; answer.maxLength = 4000; answer.required = !array(decision.options).length; answer.dataset.wsKey = `decision-answer:${decision.id}`; answer.disabled = draft.busy;
    const updateChoices = () => { for (const choice of options.children) choice.setAttribute('aria-pressed', String(choice.textContent === draft.choice)); };
    answer.addEventListener('input', () => { draft.answer = answer.value; updateChoices(); }); label.append(answer);
    const footer = node('div', '', 'ws-form-footer'), submit = node('button', draft.busy ? '正在保存…' : '确定并继续', 'ws-button ws-primary'); submit.type = 'submit'; submit.disabled = stale || draft.busy || !canWrite(work.scopeKey); submit.dataset.wsKey = `decision-submit:${decision.id}`; submit.dataset.wsConfirm = 'true';
    footer.append(submit);
    if (stale && draft.answer.trim()) footer.append(button('把草稿作为新要求', () => { if (!openRevision(decision.locator?.artifactId, decision.locator?.location)) { focusCurrentAction(); return; } const revision = revisionDraft(work.id); if (!revision.text) revision.text = `${decision.question}\n我的要求：${draft.answer}`; $('wsRevisionText').value = revision.text; $('wsRevisionText').focus(); }, `decision-revise:${decision.id}`));
    const message = node('p', draft.message, `ws-form-status${draft.error ? ' is-error' : ''}`); message.setAttribute('role', draft.error ? 'alert' : 'status'); message.setAttribute('aria-live', 'polite');
    form.append(options);
    if (decision.acceptance) {
      submit.textContent = draft.busy ? '正在保存…' : '提交验收决定';
    } else if (array(decision.options).length) {
      const supplement = node('details', '', 'ws-decision-supplement'); supplement.open = !!draft.answer || stale;
      supplement.append(node('summary', '补充说明（可选）'), label); form.append(supplement);
    } else form.append(label);
    form.append(footer, message); form.setAttribute('aria-busy', String(draft.busy)); form.addEventListener('submit', event => { event.preventDefault(); void answerDecision(decision.id); }); card.append(form); return card;
  }
  function actionItems(work) {
    return [
      ...pendingWorkDecisions(work).map(item => ({ key: `decision:${item.id}`, kind: 'decision', item })),
      ...array(detail?.approvals).filter(item => ['pending', 'expired'].includes(item.state) && !approvalSettled.has(item.id)).map(item => ({ key: `approval:${item.id}`, kind: 'approval', item })),
    ];
  }
  function renderDecisions(work, decisions = []) {
    const focusedCard = document.activeElement?.closest?.('[data-ws-decision]');
    const decision = decisions[0], localized = decision?.locator?.artifactId === selectedArtifactId;
    for (const [targetId, items] of [['wsArtifactDecisions', localized ? decisions : []], ['wsGeneralDecisions', localized ? [] : decisions]]) {
      const target = $(targetId);
      if (focusedCard && target.contains(focusedCard) && !items.some(item => item.id === focusedCard.dataset.wsDecision)) $('wsTitle').focus({ preventScroll: true });
      changed(targetId, target, [work.id, work.revision, items, items.map(item => decisionDraft(work, item)), canWrite(work.scopeKey)], () => target.replaceChildren(...items.map(item => decisionCard(work, item))), true);
    }
    // Do not replace a focused answer, but revoke stale submission immediately.
    for (const card of root.querySelectorAll('[data-ws-decision]')) {
      const decision = work.decisions.find(item => item.id === card.dataset.wsDecision); if (!decision) continue;
      const draft = decisionDraft(work, decision), stale = decision.revision !== work.revision || !!decision.answer;
      for (const control of card.querySelectorAll('button')) control.disabled = stale || draft.busy || !canWrite(work.scopeKey);
      const message = card.querySelector('.ws-form-status');
      if (message) { message.textContent = draft.message || (stale ? '这项决定已有更新。草稿仍保留在方案中，请核对最新记录。' : ''); message.classList.toggle('is-error', draft.error); message.setAttribute('role', draft.error ? 'alert' : 'status'); }
    }
  }
  function renderApprovals(work, approvals = []) {
    changed('approvals', $('wsApprovals'), [work.id, approvals, [...approvalBusy], [...approvalErrors], canWrite(work.scopeKey), approvals.map(item => approvalAvailability(item).canResolve)], () => {
      const target = $('wsApprovals'); target.replaceChildren();
      for (const approval of approvals) {
        const card = node('article', '', 'ws-decision'); card.append(node('p', '操作审批 · 仅适用于本次操作', 'ws-decision-kicker'), node('h4', approval.toolName || '核对本次操作'), node('p', approval.riskReason || '请核对本次操作的准确参数。', 'ws-decision-context'));
        const availability = approvalAvailability(approval);
        if (!availability.canResolve) card.append(node('p', '这次审批已无法处理，请等待原操作重新申请。已有成果和记录仍保留。', 'ws-form-status'));
        for (const part of approvalPreview(approval)) { const disclosure = node('details', '', 'ws-approval-preview'); disclosure.append(node('summary', part.label), node('pre', part.text, 'ws-evidence-command')); card.append(disclosure); }
        card.append(node('p', `有效至 ${timestamp(approval.expiresAt)}`, 'ws-decision-context'));
        const actions = node('div', '', 'ws-location-list');
        for (const [decision, caption] of [['approved', '批准这次操作'], ['rejected', '拒绝']]) { const action = button(caption, () => void resolveApproval(approval.id, decision), `approval:${approval.id}:${decision}`, `ws-button ${decision === 'approved' ? 'ws-primary' : 'ws-secondary'}`); if (decision === 'approved') action.dataset.wsConfirm = 'true'; action.disabled = !canWrite(work.scopeKey) || !approvalAvailability(approval, Date.now(), approvalBusy.has(approval.id)).canResolve; actions.append(action); }
        const error = node('p', approvalErrors.get(approval.id) || '', 'ws-form-status is-error'); error.setAttribute('role', 'alert'); card.append(actions, error); target.append(card);
      }
    });
  }
  function styleActionPriority() {
    const attention = !$('wsAttention').hidden, editing = attention && !$('wsRevisionPanel').hidden;
    $('wsFocusAction').classList.toggle('ws-primary', attention && (!actionEngaged || editing));
    $('wsFocusAction').classList.toggle('ws-secondary', !attention || actionEngaged && !editing);
    for (const control of $('wsActionZone').querySelectorAll('[data-ws-confirm]')) { control.classList.toggle('ws-primary', !attention || actionEngaged); control.classList.toggle('ws-secondary', attention && !actionEngaged); }
  }
  function focusCurrentAction() {
    if (!activeWork()) return;
    if ($('wsRevisionPanel').contains(document.activeElement) && actionItems(activeWork()).length) { $('wsFocusAction').focus({ preventScroll: true }); renderDetail(); }
    actionEngaged = true; styleActionPriority();
    const target = $('wsActionZone').querySelector('h4') || (!$('wsRecovery').hidden ? $('wsRecoveryTitle') : $('wsTitle'));
    target.tabIndex = -1; target.scrollIntoView?.({ block: 'start' }); target.focus({ preventScroll: true });
  }
  function renderActions(work) {
    const items = actionItems(work), oldFocus = document.activeElement?.closest?.('[data-ws-decision]');
    const staleFocused = oldFocus && work.decisions.find(item => item.id === oldFocus.dataset.wsDecision && (item.answer || item.revision !== work.revision));
    if (!items.some(item => item.key === activeActionKey)) activeActionKey = items[0]?.key || '';
    const index = items.findIndex(item => item.key === activeActionKey), active = items[index], draft = revisionDraft(work.id);
    const interrupted = !!active || !!staleFocused;
    const keepFocusedRevision = interrupted && draft.open && $('wsRevisionPanel').contains(document.activeElement);
    if (interrupted && selectionMode) cancelArtifactSelection();
    $('wsDecisionNavigation').hidden = !interrupted || keepFocusedRevision;
    $('wsDecisionCount').textContent = staleFocused ? `决定已有更新 · ${items.length} 项待处理` : active ? `${active.kind === 'approval' ? '核对操作' : '需要你决定'} · ${index + 1} / ${items.length}` : '';
    $('wsAttention').hidden = !active;
    $('wsAttentionText').textContent = active ? `${items.length} 项待确认` : '';
    $('wsFocusAction').textContent = active?.kind === 'approval' ? '核对这次操作 ↓' : '处理当前决定 ↓';
    const busy = active?.kind === 'decision' ? decisionDraft(work, active.item).busy : active ? approvalBusy.has(active.item.id) : false;
    $('wsPreviousDecision').disabled = busy || index <= 0; $('wsNextDecision').disabled = busy || index >= items.length - 1;
    renderDecisions(work, keepFocusedRevision ? [] : staleFocused ? [staleFocused] : active?.kind === 'decision' ? [active.item] : []);
    renderApprovals(work, !keepFocusedRevision && !staleFocused && active?.kind === 'approval' ? [active.item] : []);
    const recovery = !interrupted && work.status !== 'budget_exhausted' && work.tasks.some(task => task.status === 'stalled');
    $('wsRecovery').hidden = !recovery;
    $('wsRevisionPanel').hidden = !keepFocusedRevision && (interrupted || recovery || !draft.open);
    $('wsRevisionSubmit').classList.toggle('ws-primary', !keepFocusedRevision); $('wsRevisionSubmit').classList.toggle('ws-secondary', keepFocusedRevision);
    if (keepFocusedRevision) { $('wsRevisionSubmit').disabled = true; $('wsRevisionSubmit').textContent = '先处理待确认事项 · 草稿已保留'; }
    $('wsDefaultAction').hidden = interrupted || recovery || draft.open;
    const artifact = currentArtifact(work), exhausted = work.status === 'budget_exhausted';
    $('wsReviseArtifact').hidden = !artifact || exhausted;
    $('wsReviseGoal').hidden = !!artifact || exhausted;
    $('wsNextStep').textContent = exhausted ? `${workState(work).label}。成果、方案与现场均已保存，可在「协作进度」核对额度。` : artifact ? '' : workState(work).description;
    $('wsRevisionSelection').hidden = !artifact;
    $('wsSelectLocation').disabled = !canWrite(work.scopeKey) || interrupted;
    $('wsLocationSummary').textContent = draft.location ? `已选位置 · ${draft.location.slice(0, 80)}` : '修改位置（可选）';
    const conditions = workConditions(work), passed = conditions.filter(item => item.state === 'passed').length;
    const prior = artifact && artifact.revision !== work.revision;
    $('wsArtifactVerification').textContent = passed === conditions.length && conditions.length ? '当前要求已验证 · 查看验证 ↗' : prior ? `新要求待验证 · 第 ${artifact.revision} 版仍可查看 · 查看验证 ↗` : passed ? `${passed} / ${conditions.length} 项条件已有记录 · 查看验证 ↗` : '等待验证记录 · 查看验证 ↗';
    const running = work.tasks.filter(task => task.status === 'running').length;
    const queue = workspaceQueue(work);
    $('wsStageStatus').textContent = `${running ? `${running} 个模块执行中 · ` : queue?.position ? `${queue.label} · ` : ''}协作进度 ↗`;
    $('wsArtifactMetadata').hidden = !artifact;
    styleActionPriority();
  }
  function moveDecision(offset) {
    const work = activeWork(); if (!work) return;
    const items = actionItems(work), index = items.findIndex(item => item.key === activeActionKey), next = items[index + offset];
    if (!next) return;
    activeActionKey = next.key; actionEngaged = true; renderDetail();
    const heading = $('wsActionZone').querySelector('h4'); if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }
  function renderRevision(work) {
    const draft = revisionDraft(work.id);
    $('wsRevisionPanel').hidden = !draft.open;
    const candidates = work.tasks.filter(item => array(work.incrementalCandidates).includes(item.id));
    const selected = array(draft.affectedTaskIds), stale = selected.length && draft.targetRevision !== work.revision;
    $('wsRevisionScope').hidden = !selected.length && (!candidates.length || candidates.length === 1 && !work.planning);
    $('wsClearModules').disabled = draft.busy || !selected.length;
    $('wsRevisionScopeTitle').textContent = stale ? '要求已变化，请清除原模块选择' : selected.length ? `已指定 ${selected.length} 个修改模块` : '指定修改模块（可选）';
    const list = $('wsRevisionModules');
    changed('revision-modules', list, [work.id, work.revision, candidates.map(item => item.id), stale, draft.busy, draft.targetRevision], () => {
      list.replaceChildren();
      for (const item of candidates) {
        const label = node('label', '', 'ws-automation-option'), box = node('input'), title = node('span', item.title);
        box.type = 'checkbox'; box.value = item.id; box.checked = selected.includes(item.id);
        box.disabled = draft.busy || !!stale;
        if (item.writePaths?.length) title.append(node('small', item.writePaths.join('、')));
        label.append(box, title); list.append(label);
        box.addEventListener('change', () => {
          draft.affectedTaskIds = [...list.querySelectorAll('input')].filter(control => control.checked).map(control => control.value);
          draft.targetRevision = work.revision;
          $('wsClearModules').disabled = !draft.affectedTaskIds.length;
          $('wsRevisionScopeTitle').textContent = draft.affectedTaskIds.length ? `已指定 ${draft.affectedTaskIds.length} 个修改模块` : '指定修改模块（可选）';
        });
      }
    });
    if (revisionRenderedId !== work.id) {
      $('wsRevisionText').value = draft.text; $('wsRevisionAcceptance').value = draft.acceptance; $('wsRevisionLocation').value = draft.location;
      renderChecks('wsRevisionChecks', draft, work.acceptanceConditions);
      revisionRenderedId = work.id;
    }
    const artifact = work.artifacts.find(item => item.id === draft.artifactId);
    $('wsRevisionTarget').textContent = `${artifact ? `围绕「${artifact.title}」第 ${artifact.revision} 版成果` : '围绕原交付目标'}${draft.baseRevision && draft.baseRevision !== work.revision ? ` · 当前要求已更新到第 ${work.revision} 版：${work.revisions.at(-1)?.request.slice(0, 160) || '请在方案中核对具体变化'}。请核对后提交草稿` : ''}`;
    $('wsRevisionForm').setAttribute('aria-busy', String(draft.busy));
    for (const id of ['wsRevisionText', 'wsRevisionAcceptance', 'wsRevisionLocation', 'wsCloseRevision']) $(id).disabled = draft.busy;
    for (const field of $('wsRevisionChecks').querySelectorAll('fieldset')) field.disabled = draft.busy;
    $('wsRevisionSubmit').disabled = draft.busy || preferenceDraft(work).busy || work.status === 'budget_exhausted' || !canWrite(work.scopeKey);
    $('wsRevisionSubmit').textContent = draft.busy ? '正在保存…' : work.status === 'budget_exhausted' ? '额度已用完 · 草稿已保留' : draft.baseRevision && draft.baseRevision !== work.revision ? '核对后按新要求提交' : '提交这次修改';
    status('wsRevisionStatus', draft.message, draft.error);
    $('wsReviseArtifact').disabled = !canWrite(work.scopeKey); $('wsReviseGoal').disabled = !canWrite(work.scopeKey);
  }
  function renderRecovery(work) {
    const draft = recoveryDraft(work.id), stalled = work.tasks.filter(task => task.status === 'stalled');
    $('wsRecovery').hidden = !stalled.length || work.status === 'budget_exhausted';
    const reasons = $('wsRecoveryReason');
    changed('recovery-reasons', reasons, [work.id, stalled.map(task => [task.title, task.diagnosis, task.lastFailure, task.resumeCondition])], () => {
      reasons.replaceChildren();
      for (const task of stalled) {
        const row = node('article', '', 'ws-recovery-note'), [reason, ...steps] = workspaceFailureNotes(task);
        row.append(node('strong', `${task.title} · ${reason || '暂时无法继续'}`));
        for (const text of steps) row.append(node('p', text));
        reasons.append(row);
      }
    });
    const targets = stalled.map(task => [task.id, task.attempts, task.diagnosis?.code, task.diagnosis?.requiresInspection]);
    const source = JSON.stringify([work.revision, targets]);
    if (source !== draft.source) {
      // Never silently retarget typed evidence to a newly stalled task.
      const reconfirm = !!draft.source && !!(draft.evidence || draft.taskIds?.length);
      draft.source = source;
      draft.inspected = false;
      draft.taskIds = !reconfirm && stalled.length === 1 ? [stalled[0].id] : [];
      if (reconfirm) { draft.message = '暂停模块已变化，线索已保留，请重新选择。'; draft.error = true; }
      draft.choose = reconfirm || stalled.length > 1;
    }
    const list = $('wsRecoveryModules');
    $('wsRecoveryScope').hidden = !draft.choose;
    changed('recovery-modules', list, [work.id, source, draft.busy], () => {
      list.replaceChildren();
      for (const task of stalled) {
        const label = node('label', '', 'ws-automation-option'), box = node('input');
        box.type = 'checkbox'; box.value = task.id; box.checked = draft.taskIds.includes(task.id); box.disabled = draft.busy;
        const title = node('span', task.title);
        title.append(node('small', task.id));
        label.append(box, title); list.append(label);
        box.addEventListener('change', () => {
          draft.taskIds = [...list.querySelectorAll('input')].filter(item => item.checked).map(item => item.value);
          draft.inspected = false; draft.message = ''; draft.error = false; renderRecovery(work);
        });
      }
    });
    const uncertain = stalled.filter(task => draft.taskIds.includes(task.id) && task.diagnosis?.requiresInspection === true);
    $('wsRecoveryInspection').hidden = !uncertain.length;
    $('wsRecoveryTarget').textContent = uncertain.map(task => `${task.title} · 第 ${task.attempts} 次执行`).join('；');
    $('wsRecoveryInspected').checked = !!draft.inspected;
    $('wsRecoveryInspected').disabled = draft.busy || !uncertain.length;
    if (recoveryRenderedId !== work.id) { $('wsRecoveryEvidence').value = draft.evidence; recoveryRenderedId = work.id; }
    $('wsRecoveryEvidence').disabled = draft.busy;
    $('wsRecoverySubmit').disabled = draft.busy || !draft.taskIds.length || (uncertain.length > 0 && !draft.inspected) || !canWrite(work.scopeKey);
    $('wsRecoveryForm').setAttribute('aria-busy', String(draft.busy));
    status('wsRecoveryStatus', draft.message, draft.error);
  }
  function renderDetail() {
    const work = activeWork();
    $('wsDetailContent').hidden = !work; $('wsDetail').setAttribute('aria-busy', String(detailLoading));
    if (!work) { renderLessons(); $('wsAttention').hidden = true; $('wsTitle').textContent = detailFailed ? '暂时无法读取这项工作' : '正在读取这项工作…'; $('wsDetailMeta').textContent = ''; $('wsGoalDescription').textContent = ''; $('wsState').textContent = '等待记录'; $('wsState').className = 'ws-state'; $('wsRevisionNotice').hidden = true; return; }
    $('wsTitle').textContent = work.title; $('wsGoalDescription').textContent = work.goal === work.title ? '' : work.goal;
    $('wsDetailMeta').textContent = `${labelFor(work.scopeKey)} · 第 ${work.revision} 版要求`;
    $('wsSource').textContent = `持续工作 · 第 ${work.revision} 版要求`;
    $('wsIdentity').textContent = `${labelFor(work.scopeKey)} · ${work.id.slice(0, 8)}`;
    const state = workState(work), running = work.tasks.some(task => task.status === 'running');
    $('wsState').textContent = state.label; $('wsState').className = `ws-state is-${state.tone}${running ? ' is-running' : ''}`; $('wsState').title = state.description;
    renderArtifact(work);
    const artifact = currentArtifact(work), pending = work.revisions.at(-1);
    $('wsRevisionNotice').hidden = !artifact || artifact.revision === work.revision;
    $('wsRevisionNotice').textContent = artifact && artifact.revision !== work.revision ? workArtifacts(work).some(item => item.revision === work.revision) ? `正在查看第 ${artifact.revision} 版成果 · 第 ${work.revision} 版成果已就绪，可从成果版本切换查看。` : `正在查看第 ${artifact.revision} 版成果 · 第 ${work.revision} 版要求已保存${pending?.request ? `：${pending.request.length > 100 ? `${pending.request.slice(0, 100).replace(/[。.!！?？\s]+$/u, '')}…` : pending.request.replace(/[。.!！?？\s]+$/u, '')}` : ''}。` : '';
    renderContext(work); renderPreferences(work); renderRevision(work); renderRecovery(work); renderActions(work);
  }
  function render() { renderScopes(); if (mode === 'overview') renderOverview(); else if (mode === 'start') renderStart(); else renderDetail(); }
  function schedule() {
    clearTimeout(timer);
    if (isActive()) timer = setTimeout(() => void refresh().catch(() => {}), syncFailed ? 60000 : 20000);
  }
  async function refresh(fresh = false) {
    if (!isActive()) return;
    if (fresh && inFlight) { await inFlight.catch(() => {}); return refresh(); }
    if (inFlight) return inFlight;
    const selected = selectedId, scopeKey = activeScope, version = selection, epoch = mutation;
    inFlight = (async () => {
      $('wsRefresh').disabled = $('wsRetry').disabled = true;
      try {
        const [listing, inspection, execution] = await Promise.allSettled([
          api(`/api/workspaces${scopeKey ? `?${new URLSearchParams({ scopeKey })}` : ''}`),
          selected && mode === 'detail' ? api(`/api/workspaces/${encodeURIComponent(selected)}`) : Promise.resolve(undefined),
          api('/api/runtime/state'),
        ]);
        if (version !== selection || epoch !== mutation) return;
        if (listing.status === 'rejected') throw listing.reason;
        list = workspaceList(listing.value, scopeKey); syncFailed = false;
        executionFailed = execution.status === 'rejected' || !execution.value || typeof execution.value !== 'object' || execution.value.scopeEngines !== undefined && !Array.isArray(execution.value.scopeEngines);
        if (!executionFailed) {
          scopeEngines = array(execution.value.scopeEngines);
          for (const [key, draft] of startDrafts) reconcileExecution(draft, key);
          for (const [id, draft] of preferenceDrafts) { const work = cache.get(id); if (work) reconcileExecution(draft, work.scopeKey); }
        }
        for (const work of list.works) adopt(work);
        if (activeScope && !scopeFor(activeScope)) { activeScope = ''; selectedId = ''; detail = undefined; detailFailed = false; writeSelection(); show('overview', true); throw new Error('所选项目已不在当前授权中，请重新选择。'); }
        if (selected && mode === 'detail') {
          if (inspection.status === 'rejected') { detailFailed = true; throw inspection.reason; }
          const next = workspaceDetail(inspection.value, { id: selected, scopeKey: detail?.work.scopeKey });
          if (!scopeFor(next.work.scopeKey)) throw new Error('此工作的项目已不在当前授权中。');
          const work = adopt(next.work);
          detail = { ...next, work, projectLessons: lessonKey(work) === lessonKey(next.work) ? next.projectLessons : undefined };
          detailFailed = false; detailLoading = false;
        }
        lastSync = Date.now(); $('wsErrorBox').hidden = true; render();
      } catch (error) {
        if (version !== selection || epoch !== mutation) return;
        syncFailed = true; detailLoading = false; $('wsErrorBox').hidden = false;
        $('wsError').textContent = `${workspaceErrorMessage(error)}${lastSync ? ' 当前显示上次读取的记录。' : ''}`; render();
        throw error;
      } finally { $('wsRefresh').disabled = $('wsRetry').disabled = false; }
    })().finally(() => {
      inFlight = undefined; schedule();
      if (pendingRestore && isActive() && list && mode === 'overview') { const id = pendingRestore; pendingRestore = ''; void openWorkspace(id).catch(() => {}); }
    });
    return inFlight;
  }
  async function openWorkspace(id, scopeKey = '', focusAction = false) {
    if (startBusy || !workspaceWorkIdFromSearch(new URLSearchParams({ work: id }).toString())) return;
    pendingRestore = ''; actionEngaged = focusAction; writeSelection(id);
    selection++; selectedId = id; selectedArtifactId = ''; artifactPinned = false; activeActionKey = ''; closeContext(false); cancelArtifactSelection(); selectedRegion = undefined; detailFailed = false; detailLoading = true;
    const cached = cache.get(id); detail = cached ? { work: cached, approvals: [], runs: [] } : undefined;
    if (scopeKey) activeScope = scopeKey;
    show('detail', true); status('wsDetailStatus', '正在读取完整方案与成果…');
    await refresh(true).catch(() => {});
    if (selectedId === id) { detailLoading = false; status('wsDetailStatus', detailFailed || syncFailed ? '读取未完成，已保存的草稿仍然保留。' : ''); renderDetail(); if (focusAction && !detailFailed && !syncFailed) focusCurrentAction(); }
  }
  function openRevision(artifactId = '', location) {
    const work = activeWork(); if (!work || !canWrite(work.scopeKey)) return;
    const draft = revisionDraft(work.id); if (draft.busy || preferenceDraft(work).busy || actionItems(work).length || work.status === 'budget_exhausted') return; draft.open = true;
    if (artifactId) { selectedArtifactId = artifactId; artifactPinned = true; }
    draft.artifactId = artifactId;
    if (location !== undefined) { draft.location = location; $('wsRevisionLocation').value = location; }
    if (!draft.baseRevision) draft.baseRevision = work.revision;
    renderDetail(); $('wsRevisionText').focus({ preventScroll: true }); return true;
  }
  async function createWork(event) {
    event.preventDefault(); if (startBusy) return;
    const scopeKey = activeScope, draft = startDraft(); let payload;
    if (draft.step === 1) {
      if (!draft.goal.trim() || !scopeFor(scopeKey)) { draft.message = '请填写交付目标并选择一个已授权项目。'; draft.error = true; renderStart(); return; }
      if (!draft.plan.trim()) { draft.plan = draft.goal.trim(); $('wsPlan').value = draft.plan; }
      draft.step = 2; draft.message = ''; draft.error = false; renderStart(); $('wsStartTitle').focus({ preventScroll: true }); return;
    }
    if (executionFailed) { draft.message = '暂时无法读取执行能力，已保留选择与草稿。请重新读取后再保存。'; draft.error = true; renderStart(); return; }
    if (!canWrite(scopeKey)) { draft.message = syncFailed ? '连接尚未恢复，草稿已保留。请重新读取后再试。' : !list?.enabled ? '执行尚未启用。草稿已保留，可在管理中检查设置。' : !list?.configured || !list?.localCli ? '本地执行尚未就绪。草稿已保留，请在管理中检查设备执行配置。' : '项目已停用或授权有变化。草稿已保留，请检查设备与项目。'; draft.error = true; renderStart(); return; }
    const intent = { goal: draft.goal, plan: draft.plan, autoPlan: draft.autoPlan, directDelivery: !!draft.directDelivery,
      useProjectLessons: !!draft.useProjectLessons, economy: !!draft.economy, maxRuns: draft.maxRuns ?? '', priority: draft.priority ?? 'normal',
      acceptanceCriteria: draft.acceptance, checks: draft.checks, reviewHarness: draft.reviewHarness, recheckFixes: !!draft.recheckFixes, constraints: draft.constraints,
      allowFileWrites: draft.allowFileWrites, allowDeclaredChecks: draft.allowDeclaredChecks };
    try {
      const choices = reconcileExecution(draft, scopeKey);
      if (choices.preference.failover && !choices.failoverAvailable) throw new Error('故障切换暂不可用。请等待 Runner 恢复，或取消勾选后再提交。');
      if (draft.reviewHarness && !choices.reviewers.some(item => item.id === draft.reviewHarness)) throw new Error('指定的复核引擎暂不可用。请重新选择，或等待设备恢复。');
      if (draft.autoPlan && !choices.planningAvailable) throw new Error('自动分工暂不可用。请等待设备恢复，或取消勾选后按原方案执行。');
      if (draft.directDelivery && !choices.directDeliveryAvailable) throw new Error('单文件直接交付需要支持该模式的 Runner，请等待设备恢复或取消直接交付。');
      payload = workspaceCreateInput({ ...intent, scopeKey, execution: choices.preference, routingHarnesses: choices.engines.map(item => item.id) });
    }
    catch (error) {
      if (workspaceStartBudget(draft).error) $('wsBudgetOptions').open = true;
      if (/复核|分工|直接交付/.test(error.message)) $('wsDeliveryOptions').open = true;
      draft.message = error.message; draft.error = true; renderStart(); return;
    }
    const channel = `create:${scopeKey}`, body = requests.prepare(channel, payload, { ...intent, executionIntent: draft.executionIntent });
    startBusy = true; draft.message = '正在保存目标、方案与完成条件…'; draft.error = false; render();
    try {
      const work = workspaceReceipt(await api('/api/workspaces', body), { scopeKey });
      mutation++; requests.complete(channel); adopt(work); draft.message = '工作已保存。';
      startDrafts.delete(scopeKey); startRenderedScope = undefined; startBusy = false;
      notify('目标、方案与完成条件已保存，等待本地执行记录。');
      await openWorkspace(work.id, scopeKey);
    } catch (error) { requests.reject(channel, error); draft.message = workspaceErrorMessage(error) + (requests.pending(channel) ? ' 未修改草稿时，重试会沿用原提交与执行偏好。' : ''); draft.error = true; }
    finally { startBusy = false; render(); }
  }
  async function submitRevision(event) {
    event.preventDefault(); const work = activeWork(); if (!work) return;
    const draft = revisionDraft(work.id); if (draft.busy || preferenceDraft(work).busy || actionItems(work).length || work.status === 'budget_exhausted' || !canWrite(work.scopeKey)) return;
    const channel = `revise:${work.id}`; let body;
    try {
      const intent = { text: draft.text, acceptanceCriteria: draft.acceptance, checks: draft.checks, location: draft.location, artifactId: draft.artifactId, affectedTaskIds: draft.affectedTaskIds, targetRevision: draft.targetRevision };
      body = requests.retry(channel, intent) ?? requests.prepare(channel, workspaceRevisionInput(intent, work), intent);
    }
    catch (error) { draft.message = error.message; draft.error = true; renderRevision(work); return; }
    draft.busy = true; draft.message = '正在保存新的要求版本，原成果继续保留…'; draft.error = false; renderRevision(work);
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/revisions`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next);
      draft.text = ''; draft.acceptance = ''; draft.checks = []; draft.location = ''; draft.artifactId = ''; draft.affectedTaskIds = []; draft.targetRevision = undefined; draft.open = false; draft.baseRevision = saved.revision; draft.message = `第 ${saved.revision} 版要求已保存。`;
      if (selectedId === work.id) { detail = { work: saved, approvals: [], runs: [] }; revisionRenderedId = undefined; selectedRegion = undefined; cancelArtifactSelection(); $('wsTitle').focus({ preventScroll: true }); status('wsDetailStatus', `新要求已归入这项工作。已有成果仍可查看。`); }
      else notify('新要求已保存到原工作。');
      void refresh(true).catch(() => {});
    } catch (error) { requests.reject(channel, error); draft.message = workspaceErrorMessage(error); draft.error = true; if (error.status === 409) void refresh(true).catch(() => {}); }
    finally { draft.busy = false; if (selectedId === work.id) renderDetail(); }
  }
  async function submitPreferences(event) {
    event.preventDefault(); const work = activeWork(); if (!work) return;
    const draft = preferenceDraft(work);
    if (draft.busy || executionFailed || revisionDraft(work.id).busy || actionItems(work).length || work.status === 'budget_exhausted' || !canWrite(work.scopeKey)) return;
    const channel = `preferences:${work.id}`; let body;
    try {
      const choices = reconcileExecution(draft, work.scopeKey), values = choices.preference;
      if (values.failover && !choices.failoverAvailable) throw new Error('故障切换暂不可用，请重新读取执行能力。');
      body = requests.prepare(channel, workspacePreferencesRevisionInput(values, work), { executionIntent: draft.executionIntent });
    } catch (error) { draft.message = error.message; draft.error = true; renderPreferences(work); return; }
    draft.busy = true; draft.edited = true; draft.message = '正在保存执行偏好，原成果继续保留…'; draft.error = false; renderDetail();
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/revisions`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next); preferenceDrafts.delete(work.id);
      if (selectedId === work.id) { detail = { ...detail, work: saved }; status('wsDetailStatus', `第 ${saved.revision} 版执行偏好已保存，不会触发重新执行。`); }
      else notify('执行偏好已保存到原工作。');
      void refresh(true).catch(() => {});
    } catch (error) { requests.reject(channel, error); draft.message = workspaceErrorMessage(error) + (requests.pending(channel) ? ' 未修改偏好时，重试会沿用原版本、执行偏好与提交标识。' : ''); draft.error = true; if (error.status === 409) void refresh(true).catch(() => {}); }
    finally { draft.busy = false; if (selectedId === work.id) renderDetail(); }
  }
  async function answerDecision(id) {
    const work = activeWork(), decision = work?.decisions.find(item => item.id === id); if (!work || !decision) return;
    const draft = decisionDraft(work, decision); if (draft.busy || !canWrite(work.scopeKey)) return;
    const channel = `decision:${work.id}:${id}`; let body;
    try { body = requests.prepare(channel, workspaceDecisionInput({ answer: [draft.choice, draft.answer].filter(Boolean).join('\n') }, work, decision), { choice: draft.choice || '', answer: draft.answer }); }
    catch (error) { draft.message = error.message; draft.error = true; renderActions(work); return; }
    draft.busy = true; draft.message = '正在保存这项决定…'; draft.error = false;
    const card = [...root.querySelectorAll('[data-ws-decision]')].find(item => item.dataset.wsDecision === id);
    for (const control of card?.querySelectorAll('button,textarea') ?? []) control.disabled = true;
    card?.querySelector('form')?.setAttribute('aria-busy', 'true');
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/decisions/${encodeURIComponent(id)}/resolve`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next); draft.answer = ''; draft.choice = ''; draft.message = ''; draft.error = false;
      if (selectedId === work.id) { detail = { ...detail, work: saved }; $('wsTitle').focus({ preventScroll: true }); status('wsDetailStatus', decision.acceptance ? '验收决定已保存。' : '决定已保存，受影响的部分会继续推进。'); }
      else notify('决定已保存到原工作。');
      void refresh(true).catch(() => {});
    } catch (error) { requests.reject(channel, error); draft.message = workspaceErrorMessage(error); draft.error = true; if (error.status === 409) void refresh(true).catch(() => {}); }
    finally {
      draft.busy = false;
      for (const control of card?.querySelectorAll('button,textarea') ?? []) control.disabled = false;
      if (selectedId === work.id) { const current = document.activeElement; if (card?.contains(current)) $('wsTitle').focus({ preventScroll: true }); renderDetail(); }
    }
  }
  async function submitRecovery(event) {
    event.preventDefault(); const work = activeWork(); if (!work) return;
    const draft = recoveryDraft(work.id); if (draft.busy || !canWrite(work.scopeKey)) return;
    const channel = `resume:${work.id}`; let body;
    try { body = requests.prepare(channel, workspaceResumeInput({ evidence: draft.evidence, taskIds: draft.taskIds, inspected: draft.inspected }, work)); }
    catch (error) { draft.message = error.message; draft.error = true; renderRecovery(work); return; }
    draft.busy = true; draft.message = '正在保存新线索…'; draft.error = false; renderRecovery(work);
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/resume`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next); draft.evidence = ''; draft.taskIds = []; draft.source = undefined; draft.message = '新线索已保存。';
      if (selectedId === work.id) { detail = { ...detail, work: saved }; recoveryRenderedId = undefined; $('wsTitle').focus({ preventScroll: true }); status('wsDetailStatus', '新线索已保存，暂停的部分会据此继续。'); }
      void refresh(true).catch(() => {});
    } catch (error) { requests.reject(channel, error); draft.message = workspaceErrorMessage(error); draft.error = true; if (error.status === 409) void refresh(true).catch(() => {}); }
    finally { draft.busy = false; if (selectedId === work.id) renderDetail(); }
  }
  async function resolveApproval(id, decision) {
    const work = activeWork(), approval = detail?.approvals.find(item => item.id === id);
    if (!work || !approval || !canWrite(work.scopeKey) || approvalSettled.has(id) || !approvalAvailability(approval, Date.now(), approvalBusy.has(id)).canResolve) return;
    approvalBusy.add(id); approvalErrors.delete(id); renderActions(work);
    try {
      await api(`/api/runtime/approvals/${encodeURIComponent(id)}/resolve`, { decision }); mutation++; approvalSettled.add(id);
      notify(decision === 'approved' ? '已批准这次操作。' : '已拒绝这次操作。'); void refresh(true).catch(() => {});
    } catch (error) { approvalErrors.set(id, runtimeErrorMessage(error)); void refresh(true).catch(() => {}); }
    finally { approvalBusy.delete(id); if (selectedId === work.id) renderDetail(); }
  }
  function setVisible(next) { visible = !!next; clearTimeout(timer); if (!visible || document.hidden) { cancelArtifactSelection(); closeContext(false); } render(); if (isActive()) void refresh().catch(() => {}); }
  function update(snapshot = {}) { devices = array(snapshot.devices); initialized = true; render(); if (visible && !list) void refresh().catch(() => {}); }
  function changeScope(selectId) {
    if (startBusy) return;
    activeScope = $(selectId).value; if (mode !== 'start') overviewScope = activeScope;
    selection++; selectedId = ''; detail = undefined; detailFailed = false; selectedArtifactId = ''; startRenderedScope = undefined;
    show(mode === 'start' ? 'start' : 'overview'); void refresh(true).catch(() => {});
  }
  $('wsScope').addEventListener('change', () => changeScope('wsScope'));
  $('wsStartScope').addEventListener('change', () => changeScope('wsStartScope'));
  $('wsSearch').addEventListener('input', renderOverview);
  $('wsClearFilter').addEventListener('click', () => {
    $('wsSearch').value = '';
    if (activeScope) { $('wsScope').value = ''; changeScope('wsScope'); }
    else renderOverview();
  });
  $('wsNew').addEventListener('click', () => { if ($('wsNew').disabled) return; if (!scopeFor(activeScope)?.enabled) { activeScope = list.scopes.find(item => item.enabled)?.scopeKey || ''; selection++; } show('start', true); $('wsGoal').focus(); });
  function returnToList() { selection++; pendingRestore = ''; writeSelection(); activeScope = overviewScope; selectedId = ''; detail = undefined; detailFailed = false; show('overview', true); void refresh(true).catch(() => {}); }
  $('wsCancelStart').addEventListener('click', returnToList);
  $('wsBack').addEventListener('click', returnToList);
  $('wsStartPrevious').addEventListener('click', () => { const draft = startDraft(); draft.step = 1; draft.message = ''; renderStart(); $('wsGoal').focus({ preventScroll: true }); });
  for (const id of ['wsRefresh', 'wsRetry', 'wsDetailRefresh', 'wsCollaborationRefresh']) $(id).addEventListener('click', () => void refresh(true).catch(() => {}));
  $('wsManageScopes').addEventListener('click', () => { onManageScopes?.(); });
  $('wsConnectCloud').addEventListener('click', () => document.querySelector('[data-console-view="access"]')?.click());
  for (const [id, field] of [['wsGoal', 'goal'], ['wsPlan', 'plan'], ['wsAcceptance', 'acceptance'], ['wsConstraints', 'constraints']]) $(id).addEventListener('input', () => { startDraft()[field] = $(id).value; });
  $('wsAcceptance').addEventListener('input', () => renderChecks('wsStartChecks', startDraft()));
  $('wsStartReviewer').addEventListener('change', () => {
    const draft = startDraft(); draft.reviewHarness = $('wsStartReviewer').value;
    if (!draft.reviewHarness) draft.recheckFixes = false;
    renderStart();
  });
  $('wsRecheckFixes').addEventListener('change', () => { startDraft().recheckFixes = $('wsRecheckFixes').checked; renderStart(); });
  $('wsStartPriority').addEventListener('change', () => { startDraft().priority = $('wsStartPriority').value; });
  $('wsPriority').addEventListener('change', () => {
    const work = activeWork(), queue = workspaceQueue(work);
    if (!queue || $('wsPriority').disabled) return;
    priorityDrafts.set(priorityKey(work), { value: $('wsPriority').value, version: queue.version });
    renderQueue(work);
  });
  $('wsPriorityForm').addEventListener('submit', submitPriority);
  $('wsMaxRuns').addEventListener('input', () => { const draft = startDraft(); draft.maxRuns = $('wsMaxRuns').value; renderBudgetPreview(draft); });
  $('wsIncreaseLimit').addEventListener('input', () => {
    const draft = increaseDrafts.get($('wsIncreaseBudget').dataset.source);
    if (draft && !draft.busy) { draft.value = $('wsIncreaseLimit').value; draft.message = ''; draft.error = false; status('wsIncreaseStatus'); }
  });
  $('wsIncreaseForm').addEventListener('submit', increaseBudget);
  for (const [id, field] of [['wsAutoPlan', 'autoPlan'], ['wsDirectDelivery', 'directDelivery'], ['wsUseLessons', 'useProjectLessons'], ['wsEconomy', 'economy'], ['wsAllowFileWrites', 'allowFileWrites'], ['wsAllowDeclaredChecks', 'allowDeclaredChecks']]) $(id).addEventListener('change', () => { startDraft()[field] = $(id).checked; renderStart(); });
  for (const [id, field] of [['wsLessonCheck', 'conditionId'], ['wsLessonKind', 'kind'], ['wsLessonNote', 'note']]) $(id).addEventListener(field === 'note' ? 'input' : 'change', () => {
    const draft = lessonDrafts.get(lessonKey(activeWork()));
    if (draft && !draft.busy) { draft[field] = $(id).value; draft.message = ''; draft.error = false; status('wsLessonStatus'); }
  });
  $('wsLessonForm').addEventListener('submit', event => { event.preventDefault(); return changeLesson(lessonKey(activeWork())); });
  for (const prefix of ['wsStart', 'wsPreferences']) {
    const label = node('label', '', 'ws-automation-option'), box = node('input'), title = node('span', '允许安全故障切换'), hint = node('small');
    box.type = 'checkbox'; box.id = `${prefix}Failover`; hint.id = `${prefix}FailoverHint`;
    title.append(hint); label.append(box, title); label.hidden = true;
    $(`${prefix}ExecutionNote`).closest('fieldset').append(label);
    box.addEventListener('change', () => {
      const work = activeWork(), starting = prefix === 'wsStart';
      if (box.disabled || !starting && !work) return;
      const draft = starting ? startDraft() : preferenceDraft(work);
      if (box.checked) draft.execution.failover = true; else delete draft.execution.failover;
      draft.edited = true; draft.message = ''; draft.error = false; draft.executionIntent = JSON.stringify(draft.execution);
      if (starting) renderStart(); else renderPreferences(work);
    });
  }
  for (const prefix of ['wsStart', 'wsPreferences']) for (const [suffix, field] of [['Harness', 'preferredHarness'], ['Model', 'model'], ['Thinking', 'thinking']]) $(`${prefix}${suffix}`).addEventListener('change', () => {
    const work = activeWork(), starting = prefix === 'wsStart';
    if (starting ? startBusy || startDraft().step !== 2 : !work || preferenceDraft(work).busy || revisionDraft(work.id).busy) return;
    const draft = starting ? startDraft() : preferenceDraft(work);
    draft.execution[field] = $(`${prefix}${suffix}`).value;
    if (field === 'preferredHarness') {
      draft.execution.model = ''; draft.execution.thinking = ''; delete draft.execution.routing; delete draft.execution.failover;
      if (draft.execution.preferredHarness === '__adaptive') { draft.execution.routing = 'adaptive'; draft.execution.preferredHarness = ''; }
    }
    else if (field === 'model') draft.execution.thinking = '';
    // Capability downgrades keep retry identity; only a deliberate edit changes intent.
    draft.edited = true; draft.executionNotice = ''; draft.message = ''; draft.error = false;
    reconcileExecution(draft, starting ? activeScope : work.scopeKey); draft.executionIntent = JSON.stringify(draft.execution);
    if (starting) renderStart(); else renderPreferences(work);
  });
  $('wsPreferencesReset').addEventListener('click', () => {
    const work = activeWork(); if (!work || $('wsPreferencesReset').disabled) return;
    const draft = preferenceDraft(work); Object.assign(draft, executionDraft()); draft.edited = true; draft.executionNotice = ''; draft.message = ''; draft.error = false; renderPreferences(work);
  });
  $('wsPreferencesForm').addEventListener('submit', submitPreferences);
  $('wsStartForm').addEventListener('submit', createWork);
  $('wsArtifactSelect').addEventListener('change', () => selectArtifact($('wsArtifactSelect').value));
  $('wsReviseArtifact').addEventListener('click', () => openRevision(selectedArtifactId));
  $('wsReviseGoal').addEventListener('click', () => openRevision());
  $('wsCloseRevision').addEventListener('click', () => { const work = activeWork(); if (!work) return; revisionDraft(work.id).open = false; cancelArtifactSelection(); renderDetail(); $(currentArtifact(work) ? 'wsReviseArtifact' : 'wsReviseGoal').focus({ preventScroll: true }); });
  $('wsSelectLocation').addEventListener('click', toggleArtifactSelection);
  for (const [id, field] of [['wsRevisionText', 'text'], ['wsRevisionAcceptance', 'acceptance'], ['wsRevisionLocation', 'location']]) $(id).addEventListener('input', () => { const work = activeWork(); if (work) revisionDraft(work.id)[field] = $(id).value; });
  $('wsRevisionAcceptance').addEventListener('input', () => { const work = activeWork(); if (work) renderChecks('wsRevisionChecks', revisionDraft(work.id), work.acceptanceConditions); });
  $('wsRevisionForm').addEventListener('submit', submitRevision);
  $('wsClearModules').addEventListener('click', () => {
    const work = activeWork(); if (!work) return;
    const draft = revisionDraft(work.id); draft.affectedTaskIds = []; draft.targetRevision = undefined;
    signatures.delete('revision-modules'); renderRevision(work);
  });
  $('wsRecoveryEvidence').addEventListener('input', () => { if (activeWork()) recoveryDraft(activeWork().id).evidence = $('wsRecoveryEvidence').value; });
  $('wsRecoveryInspected').addEventListener('change', () => {
    const work = activeWork(); if (!work) return;
    const draft = recoveryDraft(work.id);
    draft.inspected = $('wsRecoveryInspected').checked; draft.message = ''; draft.error = false;
    renderRecovery(work);
  });
  $('wsRecoveryForm').addEventListener('submit', submitRecovery);
  $('wsFocusAction').addEventListener('click', focusCurrentAction);
  root.addEventListener('focusin', event => { if ($('wsActionZone').contains(event.target)) { actionEngaged = true; styleActionPriority(); } });
  $('wsPreviousDecision').addEventListener('click', () => moveDecision(-1));
  $('wsNextDecision').addEventListener('click', () => moveDecision(1));
  $('wsOpenContext').addEventListener('click', () => openContext());
  $('wsViewPlan').addEventListener('click', () => openContext('plan'));
  $('wsArtifactVerification').addEventListener('click', () => openContext('evidence'));
  $('wsStageStatus').addEventListener('click', () => openContext('collaboration'));
  $('wsShowVersions').addEventListener('click', () => { $('wsMoreMenu').open = false; openContext('plan'); contextOpener = $('wsMoreMenu').querySelector('summary'); $('wsRevisionHistorySection').open = true; });
  $('wsCloseContext').addEventListener('click', () => closeContext());
  $('wsContextDrawer').addEventListener('cancel', event => { event.preventDefault(); closeContext(); });
  $('wsContextDrawer').addEventListener('click', event => {
    const drawer = $('wsContextDrawer');
    if (event.target !== drawer || !drawer.open) return;
    const rect = drawer.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0 && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) closeContext();
  });
  $('wsContextDrawer').addEventListener('close', () => { if (contextOpener) { const opener = contextOpener; contextOpener = undefined; if (visible && root.contains(opener)) opener.focus({ preventScroll: true }); } });
  for (const tab of $('wsContextTabs').querySelectorAll('[data-ws-tab]')) tab.addEventListener('click', () => setContextTab(tab.dataset.wsTab, true));
  $('wsContextTabs').addEventListener('keydown', event => {
    const tabs = [...$('wsContextTabs').querySelectorAll('[data-ws-tab]')], index = tabs.indexOf(document.activeElement);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    setContextTab(tabs[next].dataset.wsTab, true);
  });
  root.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && event.target?.tagName?.toUpperCase() === 'TEXTAREA') {
      const form = event.target.closest?.('form');
      const submit = [...(form?.querySelectorAll?.('button') ?? [])].find(item => item.type === 'submit' && !item.disabled);
      if (form && submit) {
        event.preventDefault();
        if (typeof form.requestSubmit === 'function') form.requestSubmit(submit);
        else if (typeof form.dispatchEvent === 'function') form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        else form.emit?.('submit');
        return;
      }
    }
    if (event.key === 'Escape') {
      if (selectionMode) { event.preventDefault(); cancelArtifactSelection(true); }
      else if ($('wsContextDrawer').open) { event.preventDefault(); closeContext(); }
      else if ($('wsMoreMenu').open) { $('wsMoreMenu').open = false; $('wsMoreMenu').querySelector('summary').focus(); }
      else if ($('wsFilterMenu').open) { $('wsFilterMenu').open = false; $('wsFilterMenu').querySelector('summary').focus(); }
      else if (mode === 'detail' && activeWork() && revisionDraft(activeWork().id).open && !revisionDraft(activeWork().id).busy) $('wsCloseRevision').click();
    }
    if (event.key === 'Tab' && $('wsContextDrawer').open) {
      const controls = [...$('wsContextDrawer').querySelectorAll('button,a,input,select,textarea,summary,[tabindex]')].filter(item => !item.disabled && item.tabIndex >= 0 && !item.closest('[hidden]'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement))) { event.preventDefault(); first?.focus(); }
    }
  });
  document.addEventListener('click', event => { for (const id of ['wsFilterMenu', 'wsMoreMenu']) { const menu = $(id); if (menu.open && !menu.contains(event.target)) menu.open = false; } });
  root.addEventListener('focusout', () => { void Promise.resolve().then(() => { if (mode === 'detail' && activeWork()) renderDetail(); }); });
  document.addEventListener('visibilitychange', () => setVisible(visible));
  render();
  return { update, setVisible, refresh, openWorkspace };
}
