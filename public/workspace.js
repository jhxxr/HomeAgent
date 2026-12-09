import {
  artifactContentUrl, artifactSelectionLocation, createWorkspaceRequests, pendingWorkDecisions, workArtifacts, workConditions,
  workScopeLabel, workState, workText, workTime, workEvidenceMatches, workspaceCreateInput, workspaceDecisionInput,
  workspaceDetail, workspaceErrorMessage, workspaceGroups, workspaceList, workspaceReceipt,
  workspaceResumeInput, workspaceRevisionInput, workspaceWorkIdFromSearch, workspaceExecutionChoices, workspaceExecutionSummary,
  workspacePreferencesRevisionInput,
} from './workspace-model.js';
import { approvalAvailability, approvalPreview, runtimeErrorMessage } from './runtime-model.js';

const node = (tag, content = '', className = '') => { const item = document.createElement(tag); item.textContent = content; if (className) item.className = className; return item; };
const timestamp = value => workTime(value) ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '时间未记录';
const sourceLabel = value => ['browser', 'admin', 'operator'].includes(value) ? '工作空间' : workText(value).startsWith('mcp:') ? '授权客户端' : workText(value) || '交接入口';
const taskLabels = { pending: '等待推进', queued: '已排入执行', running: '正在执行', verified: '已验证', blocked: '等待确认', stalled: '等待新线索' };
const array = value => Array.isArray(value) ? value : [];

/** The entry shell owns authentication and CSRF. api is its existing same-origin helper. */
export function createWorkspaceConsole({ api, notify = () => {}, onManageScopes } = {}) {
  const $ = id => document.getElementById(id), root = $('console-view-workspaces');
  if (!root) return { update() {}, setVisible() {}, refresh: async () => {}, openWorkspace: async () => {} };
  const signatures = new Map(), cache = new Map(), startDrafts = new Map(), revisionDrafts = new Map(), decisionDrafts = new Map(), recoveryDrafts = new Map(), preferenceDrafts = new Map();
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
    if (!startDrafts.has(activeScope)) startDrafts.set(activeScope, { goal: '', plan: '', acceptance: '', constraints: '', allowFileWrites: false, allowDeclaredChecks: false, ...executionDraft(), step: 1, message: '', error: false });
    return startDrafts.get(activeScope);
  };
  const revisionDraft = id => {
    if (!revisionDrafts.has(id)) revisionDrafts.set(id, { text: '', acceptance: '', location: '', artifactId: '', open: false, message: '', error: false, busy: false, baseRevision: cache.get(id)?.revision });
    return revisionDrafts.get(id);
  };
  const executionSelection = preferences => ({ preferredHarness: workText(preferences?.preferredHarness), model: workText(preferences?.model), thinking: workText(preferences?.thinking) });
  function executionDraft(preferences) {
    const execution = executionSelection(preferences);
    return { execution, executionIntent: JSON.stringify(execution) };
  }
  function preferenceDraft(work) {
    const source = JSON.stringify([work.revision, work.preferences]);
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
    for (const [suffix, options, selected, placeholder] of [
      ['Harness', choices.engines, choices.preference.preferredHarness, choices.defaultLabel],
      ['Model', choices.models, choices.preference.model, 'CLI 默认'],
      ['Thinking', choices.thinkingLevels, choices.preference.thinking, '默认'],
    ]) {
      const select = $(`${prefix}${suffix}`);
      const displayed = executionFailed && selected && !options.some(choice => choice.id === selected) ? [...options, { id: selected, label: `已选：${selected}（等待核对）` }] : options;
      changed(`${prefix}${suffix}`, select, [displayed, selected, placeholder], () => {
        const fallback = node('option', placeholder); fallback.value = ''; select.replaceChildren(fallback);
        for (const choice of displayed) { const option = node('option', choice.label); option.value = choice.id; select.append(option); }
        select.value = selected;
      });
      select.disabled = disabled || executionFailed || !options.length;
    }
    $(`${prefix}ExecutionNote`).textContent = [draft.executionNotice, executionFailed ? '暂时无法读取执行能力，已保留选择与草稿。重新读取成功后再保存。' : !choices.engines.length ? '当前项目尚未上报引擎与模型，沿用项目与 CLI 默认。' : !choices.preference.preferredHarness ? '选择已上报的引擎后，可选择模型与支持的思考等级。' : !choices.models.length ? '此引擎未上报可选模型，使用 CLI 默认；思考等级以模型上报能力为准。' : '模型与思考偏好仅用于所选引擎；模块指定其他引擎时沿用其 CLI 默认。'].filter(Boolean).join(' ');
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
    $('wsPreferencesRevision').textContent = pending ? '先处理当前待确认事项，偏好草稿会保留。' : work.status === 'budget_exhausted' ? '本轮执行额度已用完，已保存的偏好与草稿保留。' : draft.baseRevision !== work.revision ? `当前要求已从第 ${draft.baseRevision} 版更新到第 ${work.revision} 版。请核对已保存的偏好；提交会按最新要求保存。` : '保存为本项工作的新要求版本，后续执行使用新偏好。';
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
    if (mode !== 'detail') { cancelArtifactSelection(); closeContext(false); }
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
    $('wsOverviewTitle').textContent = !list ? syncFailed ? '暂时无法读取工作。' : '正在读取你的工作。' : !all.length ? '从一个明确的目标开始。' : decisions ? `${decisions} 项决定等你确认，${counts.active} 项工作进行中。` : counts.attention ? `${counts.attention} 项工作需要你的关注，${counts.active} 项进行中。` : counts.active ? `工作正在继续，${counts.active} 项进行中。` : counts.completed === all.length ? '成果已就绪，随时可以继续修改。' : '工作记录已保存，等待核对。';
    changed('filters', $('wsFilters'), [filter, counts], () => {
      $('wsFilters').replaceChildren();
      for (const [key, label] of [['all', '全部'], ['attention', '需要我'], ['active', '进行中'], ['completed', '已完成']]) {
        const control = button(`${label} ${counts[key]}`, () => { filter = key; renderOverview(); }, `filter:${key}`, 'ws-filter');
        control.setAttribute('aria-pressed', String(filter === key)); $('wsFilters').append(control);
      }
    });
    const subset = all.filter(work => filter === 'all' || filter === 'attention' && needsAttention(work) || filter === 'active' && ['accepted', 'running'].includes(work.status) || filter === 'completed' && workState(work).complete);
    const works = workspaceGroups(subset, $('wsSearch').value);
    $('wsListStatus').textContent = !list ? '正在读取工作…' : `${works.length} 项工作${list.works.length >= 200 ? ' · 最近记录' : ''}`;
    $('wsConnectCloud').hidden = !list || all.length > 0;
    changed('work-list', $('wsWorkList'), [works, devices, filter], () => {
      const target = $('wsWorkList'); target.replaceChildren();
      if (!works.length) return empty(target, !list ? '正在读取工作记录…' : all.length ? '这里暂时没有符合条件的工作。' : '写下目标并核对完成条件。云助手已交办的工作也会直接出现在这里。');
      for (const work of works) {
        const row = node('article', '', 'ws-work-card'), copy = node('div', '', 'ws-work-copy'), state = workState(work), artifacts = workArtifacts(work), decisions = pendingWorkDecisions(work);
        copy.append(node('h3', work.title), node('p', decisions.length ? `${decisions.length} 项决定待确认` : artifacts.length ? `${artifacts[0].title}${artifacts[0].revision < work.revision ? ' · 新要求已保存，上一版仍可查看' : ' · 成果可查看'}` : state.description, 'ws-card-result'));
        const last = work.history.at(-1);
        copy.append(node('p', `${last?.text || state.label} · ${timestamp(last?.at || work.updatedAt)}`, 'ws-card-change'));
        const action = button(decisions.length ? '处理决定 →' : artifacts.length ? '查看成果 →' : '查看进展 →', () => void openWorkspace(work.id, work.scopeKey, needsAttention(work)), `open:${work.id}`, 'ws-card-open');
        action.setAttribute('aria-label', `${work.title}，${decisions.length ? '处理决定' : artifacts.length ? '查看成果' : '查看进展'}`);
        row.append(copy, action); target.append(row);
      }
    });
  }
  function renderStart() {
    const draft = startDraft(), confirm = draft.step === 2;
    if (startRenderedScope !== activeScope) {
      $('wsGoal').value = draft.goal; $('wsPlan').value = draft.plan; $('wsAcceptance').value = draft.acceptance; $('wsConstraints').value = draft.constraints;
      $('wsAllowFileWrites').checked = draft.allowFileWrites; $('wsAllowDeclaredChecks').checked = draft.allowDeclaredChecks;
      startRenderedScope = activeScope;
    }
    $('wsStartGoalStep').hidden = confirm; $('wsStartConfirmStep').hidden = !confirm; $('wsStartPrevious').hidden = !confirm;
    $('wsStartStep').textContent = `开始工作 · ${confirm ? 2 : 1} / 2`;
    $('wsStartTitle').textContent = confirm ? '核对方案，再开始。' : '这次，要完成什么？';
    $('wsStartDescription').textContent = confirm ? '执行会沿着你认可的方案推进，完成条件会保留验证记录。' : '写下目标，也可以粘贴已经讨论好的完整方案。';
    $('wsGoalReview').textContent = draft.goal;
    const automation = [draft.allowFileWrites ? '允许在隔离工作目录内修改文件' : '', draft.allowDeclaredChecks ? '自动运行已配置的验证命令' : ''].filter(Boolean);
    $('wsAutomationSummary').hidden = !automation.length; $('wsAutomationSummary').textContent = automation.length ? `本项工作已选择：${automation.join('；')}。` : '';
    $('wsAllowFileWrites').disabled = $('wsAllowDeclaredChecks').disabled = startBusy || !confirm;
    renderExecution('wsStart', draft, activeScope, startBusy || !confirm);
    const scope = scopeFor(activeScope), device = devices.find(item => item.id === scope?.deviceId);
    $('wsStartContext').textContent = !scope ? '选择目标项目后继续。' : `${labelFor(activeScope)}${!scope.enabled ? ' · 项目已停用，请先检查项目设置。' : device?.online === false ? ' · 设备离线，可保存排队；连接恢复后才会执行。' : ''}${!list?.enabled ? ' · 工作空间执行尚未启用，草稿会保留。' : !list?.configured || !list?.localCli ? ' · 本地执行尚未配置就绪，草稿会保留。' : ''}`;
    status('wsStartStatus', draft.message, draft.error);
    $('wsStartSubmit').disabled = startBusy || !isActive() || confirm && executionFailed;
    $('wsStartSubmit').textContent = startBusy ? '正在保存…' : confirm ? '保存方案并开始' : '下一步 · 核对方案';
    $('wsStartForm').setAttribute('aria-busy', String(startBusy));
    for (const id of ['wsGoal', 'wsPlan', 'wsAcceptance', 'wsConstraints']) $(id).disabled = startBusy || (id === 'wsGoal' ? confirm : !confirm);
    $('wsAcceptance').required = confirm; $('wsPlan').required = confirm;
    $('wsCancelStart').disabled = $('wsStartPrevious').disabled = startBusy;
  }
  function drawPlan(target, work) {
    target.replaceChildren();
    if (work.plan.trim()) target.append(node('p', work.plan, 'ws-intro'));
    const tasks = node('ol');
    for (const task of work.tasks) {
      const row = node('li'), evidence = work.evidence.filter(item => item.revision === work.revision && item.taskId === task.id);
      row.append(node('strong', task.title));
      const verified = task.status === 'verified' && evidence.some(item => item.passed);
      row.append(node('p', `${task.status === 'verified' && !verified ? '验证记录待核对' : taskLabels[task.status] || '状态未记录'}${task.dependsOn?.length ? ` · 等待前置部分：${task.dependsOn.map(id => work.tasks.find(item => item.id === id)?.title || id).join('、')}` : ''}`, 'ws-plan-note'));
      if (task.lastFailure && ['stalled', 'blocked'].includes(task.status)) row.append(node('p', task.lastFailure, 'ws-plan-note'));
      if (task.resumeCondition && ['stalled', 'blocked'].includes(task.status)) row.append(node('p', `继续条件：${task.resumeCondition}`, 'ws-plan-note'));
      tasks.append(row);
    }
    if (tasks.children.length) target.append(tasks);
  }
  function renderEvidence(work) {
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
      return;
    }
    changed('artifact-options', $('wsArtifactSelect'), artifacts.map(item => [item.id, item.title, item.revision]), () => {
      const select = $('wsArtifactSelect'); select.replaceChildren();
      for (const item of artifacts) { const option = node('option', `成果 · 第 ${item.revision} 版 · ${item.title}`); option.value = item.id; select.append(option); }
    });
    $('wsArtifactSelect').value = artifact.id;
    $('wsArtifactSelect').hidden = artifacts.length < 2;
    $('wsArtifactHeading').textContent = artifact.title;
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
    contextTab = ['plan', 'evidence', 'activity'].includes(tab) ? tab : 'plan';
    for (const control of $('wsContextTabs').querySelectorAll('[data-ws-tab]')) {
      const selected = control.dataset.wsTab === contextTab;
      control.setAttribute('aria-selected', String(selected)); control.tabIndex = selected ? 0 : -1;
      $(control.getAttribute('aria-controls')).hidden = !selected;
      if (selected && focus) control.focus({ preventScroll: true });
    }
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
  function renderContext(work) {
    renderEvidence(work);
    changed('saved-plan', $('wsSavedPlan'), [work.id, work.plan, work.tasks, work.evidence], () => drawPlan($('wsSavedPlan'), work));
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
    if (array(decision.options).length) {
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
    $('wsNextStep').textContent = exhausted ? '本轮执行额度已用完。成果、方案与现场均已保存，可在详情中核对。' : artifact ? '' : workState(work).description;
    $('wsRevisionSelection').hidden = !artifact;
    $('wsSelectLocation').disabled = !canWrite(work.scopeKey) || interrupted;
    $('wsLocationSummary').textContent = draft.location ? `已选位置 · ${draft.location.slice(0, 80)}` : '修改位置（可选）';
    const conditions = workConditions(work), passed = conditions.filter(item => item.state === 'passed').length;
    const prior = artifact && artifact.revision !== work.revision;
    $('wsArtifactVerification').textContent = passed === conditions.length && conditions.length ? '当前要求已验证 · 查看验证 ↗' : prior ? `新要求待验证 · 第 ${artifact.revision} 版仍可查看 · 查看验证 ↗` : passed ? `${passed} / ${conditions.length} 项条件已有记录 · 查看验证 ↗` : '等待验证记录 · 查看验证 ↗';
    const running = work.tasks.filter(task => task.status === 'running');
    $('wsStageStatus').textContent = running.length > 1 ? `${running.length} 个模块正在同时执行` : '';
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
    if (revisionRenderedId !== work.id) {
      $('wsRevisionText').value = draft.text; $('wsRevisionAcceptance').value = draft.acceptance; $('wsRevisionLocation').value = draft.location;
      revisionRenderedId = work.id;
    }
    const artifact = work.artifacts.find(item => item.id === draft.artifactId);
    $('wsRevisionTarget').textContent = `${artifact ? `围绕「${artifact.title}」第 ${artifact.revision} 版成果` : '围绕原交付目标'}${draft.baseRevision && draft.baseRevision !== work.revision ? ` · 当前要求已更新到第 ${work.revision} 版：${work.revisions.at(-1)?.request.slice(0, 160) || '请在方案中核对具体变化'}。请核对后提交草稿` : ''}`;
    $('wsRevisionForm').setAttribute('aria-busy', String(draft.busy));
    for (const id of ['wsRevisionText', 'wsRevisionAcceptance', 'wsRevisionLocation', 'wsCloseRevision']) $(id).disabled = draft.busy;
    $('wsRevisionSubmit').disabled = draft.busy || preferenceDraft(work).busy || work.status === 'budget_exhausted' || !canWrite(work.scopeKey);
    $('wsRevisionSubmit').textContent = draft.busy ? '正在保存…' : work.status === 'budget_exhausted' ? '额度已用完 · 草稿已保留' : draft.baseRevision && draft.baseRevision !== work.revision ? '核对后按新要求提交' : '提交这次修改';
    status('wsRevisionStatus', draft.message, draft.error);
    $('wsReviseArtifact').disabled = !canWrite(work.scopeKey); $('wsReviseGoal').disabled = !canWrite(work.scopeKey);
  }
  function renderRecovery(work) {
    const draft = recoveryDraft(work.id), stalled = work.tasks.filter(task => task.status === 'stalled');
    $('wsRecovery').hidden = !stalled.length || work.status === 'budget_exhausted';
    $('wsRecoveryReason').textContent = stalled.map(task => `${task.title}：${task.lastFailure || '暂时无法继续'}${task.resumeCondition ? `；继续条件：${task.resumeCondition}` : ''}`).join('\n');
    if (recoveryRenderedId !== work.id) { $('wsRecoveryEvidence').value = draft.evidence; recoveryRenderedId = work.id; }
    $('wsRecoveryEvidence').disabled = draft.busy; $('wsRecoverySubmit').disabled = draft.busy || !canWrite(work.scopeKey); $('wsRecoveryForm').setAttribute('aria-busy', String(draft.busy));
    status('wsRecoveryStatus', draft.message, draft.error);
  }
  function renderDetail() {
    const work = activeWork();
    $('wsDetailContent').hidden = !work; $('wsDetail').setAttribute('aria-busy', String(detailLoading));
    if (!work) { $('wsAttention').hidden = true; $('wsTitle').textContent = detailFailed ? '暂时无法读取这项工作' : '正在读取这项工作…'; $('wsGoalDescription').textContent = ''; $('wsState').textContent = '等待记录'; $('wsRevisionNotice').hidden = true; return; }
    $('wsTitle').textContent = work.title; $('wsGoalDescription').textContent = work.goal === work.title ? '' : work.goal;
    $('wsSource').textContent = `持续工作 · 第 ${work.revision} 版要求`;
    $('wsIdentity').textContent = `${labelFor(work.scopeKey)} · ${work.id.slice(0, 8)}`;
    const state = workState(work); $('wsState').textContent = state.label; $('wsState').className = `ws-state is-${state.tone}`; $('wsState').title = state.description;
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
          detail = { ...next, work: adopt(next.work) }; detailFailed = false; detailLoading = false;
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
    try { payload = workspaceCreateInput({ scopeKey, goal: draft.goal, plan: draft.plan, acceptanceCriteria: draft.acceptance, constraints: draft.constraints, allowFileWrites: draft.allowFileWrites, allowDeclaredChecks: draft.allowDeclaredChecks, execution: reconcileExecution(draft, scopeKey).preference }); }
    catch (error) { draft.message = error.message; draft.error = true; renderStart(); return; }
    const channel = `create:${scopeKey}`, body = requests.prepare(channel, payload, { goal: draft.goal, plan: draft.plan, acceptance: draft.acceptance, constraints: draft.constraints, allowFileWrites: draft.allowFileWrites, allowDeclaredChecks: draft.allowDeclaredChecks, executionIntent: draft.executionIntent });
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
    try { body = requests.prepare(channel, workspaceRevisionInput({ text: draft.text, acceptanceCriteria: draft.acceptance, location: draft.location, artifactId: draft.artifactId }, work), { text: draft.text, acceptance: draft.acceptance, location: draft.location, artifactId: draft.artifactId }); }
    catch (error) { draft.message = error.message; draft.error = true; renderRevision(work); return; }
    draft.busy = true; draft.message = '正在保存新的要求版本，原成果继续保留…'; draft.error = false; renderRevision(work);
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/revisions`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next);
      draft.text = ''; draft.acceptance = ''; draft.location = ''; draft.artifactId = ''; draft.open = false; draft.baseRevision = saved.revision; draft.message = `第 ${saved.revision} 版要求已保存。`;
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
      const values = reconcileExecution(draft, work.scopeKey).preference;
      body = requests.prepare(channel, workspacePreferencesRevisionInput(values, work), { executionIntent: draft.executionIntent });
    } catch (error) { draft.message = error.message; draft.error = true; renderPreferences(work); return; }
    draft.busy = true; draft.edited = true; draft.message = '正在保存执行偏好，原成果继续保留…'; draft.error = false; renderDetail();
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/revisions`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next); preferenceDrafts.delete(work.id);
      if (selectedId === work.id) { detail = { work: saved, approvals: [], runs: [] }; status('wsDetailStatus', `执行偏好已保存到第 ${saved.revision} 版要求。`); }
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
      if (selectedId === work.id) { detail = { ...detail, work: saved }; $('wsTitle').focus({ preventScroll: true }); status('wsDetailStatus', '决定已保存，受影响的部分会继续推进。'); }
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
    try { body = requests.prepare(channel, workspaceResumeInput({ evidence: draft.evidence }, work), { evidence: draft.evidence }); }
    catch (error) { draft.message = error.message; draft.error = true; renderRecovery(work); return; }
    draft.busy = true; draft.message = '正在保存新线索…'; draft.error = false; renderRecovery(work);
    try {
      const next = workspaceReceipt(await api(`/api/workspaces/${encodeURIComponent(work.id)}/resume`, body), { id: work.id, scopeKey: work.scopeKey });
      mutation++; requests.complete(channel); const saved = adopt(next); draft.evidence = ''; draft.message = '新线索已保存。';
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
  $('wsNew').addEventListener('click', () => { if ($('wsNew').disabled) return; if (!scopeFor(activeScope)?.enabled) { activeScope = list.scopes.find(item => item.enabled)?.scopeKey || ''; selection++; } show('start', true); $('wsGoal').focus(); });
  function returnToList() { selection++; pendingRestore = ''; writeSelection(); activeScope = overviewScope; selectedId = ''; detail = undefined; detailFailed = false; show('overview', true); void refresh(true).catch(() => {}); }
  $('wsCancelStart').addEventListener('click', returnToList);
  $('wsBack').addEventListener('click', returnToList);
  $('wsStartPrevious').addEventListener('click', () => { const draft = startDraft(); draft.step = 1; draft.message = ''; renderStart(); $('wsGoal').focus({ preventScroll: true }); });
  for (const id of ['wsRefresh', 'wsRetry', 'wsDetailRefresh']) $(id).addEventListener('click', () => void refresh(true).catch(() => {}));
  $('wsManageScopes').addEventListener('click', () => { onManageScopes?.(); });
  $('wsConnectCloud').addEventListener('click', () => document.querySelector('[data-console-view="access"]')?.click());
  for (const [id, field] of [['wsGoal', 'goal'], ['wsPlan', 'plan'], ['wsAcceptance', 'acceptance'], ['wsConstraints', 'constraints']]) $(id).addEventListener('input', () => { startDraft()[field] = $(id).value; });
  for (const [id, field] of [['wsAllowFileWrites', 'allowFileWrites'], ['wsAllowDeclaredChecks', 'allowDeclaredChecks']]) $(id).addEventListener('change', () => { startDraft()[field] = $(id).checked; renderStart(); });
  for (const prefix of ['wsStart', 'wsPreferences']) for (const [suffix, field] of [['Harness', 'preferredHarness'], ['Model', 'model'], ['Thinking', 'thinking']]) $(`${prefix}${suffix}`).addEventListener('change', () => {
    const work = activeWork(), starting = prefix === 'wsStart';
    if (starting ? startBusy || startDraft().step !== 2 : !work || preferenceDraft(work).busy || revisionDraft(work.id).busy) return;
    const draft = starting ? startDraft() : preferenceDraft(work);
    draft.execution[field] = $(`${prefix}${suffix}`).value;
    if (field === 'preferredHarness') { draft.execution.model = ''; draft.execution.thinking = ''; }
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
  $('wsRevisionForm').addEventListener('submit', submitRevision);
  $('wsRecoveryEvidence').addEventListener('input', () => { if (activeWork()) recoveryDraft(activeWork().id).evidence = $('wsRecoveryEvidence').value; });
  $('wsRecoveryForm').addEventListener('submit', submitRecovery);
  $('wsFocusAction').addEventListener('click', focusCurrentAction);
  root.addEventListener('focusin', event => { if ($('wsActionZone').contains(event.target)) { actionEngaged = true; styleActionPriority(); } });
  $('wsPreviousDecision').addEventListener('click', () => moveDecision(-1));
  $('wsNextDecision').addEventListener('click', () => moveDecision(1));
  $('wsOpenContext').addEventListener('click', () => openContext());
  $('wsViewPlan').addEventListener('click', () => openContext('plan'));
  $('wsArtifactVerification').addEventListener('click', () => openContext('evidence'));
  $('wsShowVersions').addEventListener('click', () => { $('wsMoreMenu').open = false; openContext('plan'); contextOpener = $('wsMoreMenu').querySelector('summary'); $('wsRevisionHistorySection').open = true; });
  $('wsCloseContext').addEventListener('click', () => closeContext());
  $('wsContextDrawer').addEventListener('cancel', event => { event.preventDefault(); closeContext(); });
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
