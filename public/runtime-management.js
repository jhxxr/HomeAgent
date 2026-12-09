import {
  accessLabel, agentSessionGroups, agentSessionTitle, agentThreadTurns, approvalAvailability, approvalDetails, approvalPreview,
  diffLines, harnessLabel, jsonText, memoryPath, memoryStats, replySession, runtimeErrorMessage, runtimeStatus,
  scopeInput, sessionFacts, sessionPointer, shouldApplyMemoryResponse, textValue, timerInput, validateMemory,
} from './runtime-model.js';
import { createPushControls } from './push.js';

const labels = { pending: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消', idle: '空闲', waiting_approval: '等待批准', archived: '已归档', queued: '等待发送', sending: '发送中', sent: '已确认送达', suppressed: '已去重', dead: '发送失败' };
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8640000000000000 ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
const node = (tag, content = '', className = '') => { const item = document.createElement(tag); item.textContent = content; if (className) item.className = className; return item; };
const empty = (target, content) => target.replaceChildren(node('p', content, 'runtime-empty'));

/** Project administration and read-only history use the dashboard's authenticated API helper. */
export function createRuntimeManagement({ api, notify, ask, onOpenHistory = () => {} }) {
  const $ = id => document.getElementById(id), root = document.body;
  const scopeForm = $('runtimeScopeForm'), timerForm = $('runtimeTimerForm');
  const field = (form, name) => form.elements.namedItem(name);
  const pushControls = createPushControls({ api, notify });
  const signatures = new Map(), resolving = new Set(), decisions = new Map(), approvalErrors = new Map();
  const timerMutations = new Set(), timerErrors = new Map(), memoryDrafts = new Map(), memoryPaths = new Map(), memoryFiles = new Map(), formDisabled = new WeakMap();
  let state, devices = [], initialized = false, visible = false, inFlight, pollTimer, clockTimer;
  let activeScope = '', serverOffset = 0, lastSync = 0, scopeBusy = false, timerBusy = false, scopeDirty = false;
  let selectedSession, sessionRequest = 0, scopeRevision = 0, selectAfterRefresh, suggestedScopeKey = '';
  let syncFailed = false, stateRevision = 0, readSequence = 0;
  const now = () => Date.now() + serverOffset;
  const scope = () => state?.scopes.find(item => item.scopeKey === activeScope);
  const ready = () => !syncFailed && runtimeStatus(state).ready && !!scope()?.enabled;

  function status(id, message = '', error = false) {
    const target = $(id); target.textContent = message; target.classList.toggle('runtime-error', error);
    target.setAttribute('role', error ? 'alert' : 'status');
  }
  function changed(key, value, render) {
    const signature = JSON.stringify(value);
    if (signatures.get(key) === signature) return;
    signatures.set(key, signature);
    const focusKey = root.contains(document.activeElement) ? document.activeElement.dataset.runtimeKey : undefined;
    render();
    if (focusKey && !root.contains(document.activeElement)) {
      const target = [...root.querySelectorAll('[data-runtime-key]')].find(item => item.dataset.runtimeKey === focusKey);
      if (target) (target.disabled ? target.closest('article') : target)?.focus();
      else if (focusKey.startsWith('approval')) $('runtimeApprovalsTitle').focus();
      else if (focusKey.startsWith('timer')) $('runtimeTimersTitle').focus();
    }
  }
  function action(label, callback, key = '', danger = false) {
    const button = node('button', label, danger ? 'danger' : 'secondary'); button.type = 'button';
    if (key) button.dataset.runtimeKey = key;
    button.addEventListener('click', callback); return button;
  }
  function previewNode(part) {
    const preview = node('pre', '', 'runtime-preview'); preview.tabIndex = 0;
    if (part.format === 'diff') for (const line of diffLines(part.text)) preview.append(node('span', `${line.text}\n`, `runtime-diff-line is-${line.kind}`));
    else preview.textContent = part.text;
    return preview;
  }
  function busyForm(form, busy) {
    form.setAttribute('aria-busy', String(busy));
    if (busy) {
      const controls = [...form.querySelectorAll('input,select,textarea,button')].map(input => [input, input.disabled]);
      formDisabled.set(form, controls); for (const [input] of controls) input.disabled = true;
    } else {
      for (const [input, disabled] of formDisabled.get(form) ?? []) input.disabled = disabled;
      formDisabled.delete(form);
    }
  }
  function options(input, items, placeholder, selected = input.value) {
    input.replaceChildren();
    if (placeholder !== null) { const option = node('option', placeholder); option.value = ''; input.append(option); }
    for (const [value, caption] of items) { const option = node('option', caption); option.value = value; input.append(option); }
    input.value = items.some(([value]) => value === selected) ? selected : '';
  }
  function context(scopeKey) {
    const binding = state?.scopes.find(item => item.scopeKey === scopeKey);
    const device = devices.find(item => item.id === binding?.deviceId), project = device?.projects?.find(item => item.id === binding?.projectId);
    return binding ? `${device?.name ?? binding.deviceId} / ${project?.name ?? binding.projectId}` : scopeKey;
  }
  function selectScope(scopeKey) {
    if (activeScope !== scopeKey) { activeScope = scopeKey; scopeRevision++; status('runtimeTimerStatus'); }
  }
  function renderScopes() {
    changed('scope-options', state.scopes.map(item => [item.scopeKey, context(item.scopeKey), item.enabled]), () => {
      options($('runtimeScope'), state.scopes.map(item => [item.scopeKey, `${context(item.scopeKey)}${item.enabled ? '' : '（已停用）'}`]), state.scopes.length ? null : '尚未绑定项目', activeScope);
      options($('runtimeScopeEdit'), state.scopes.map(item => [item.scopeKey, `${context(item.scopeKey)} · ${item.scopeKey}`]), '新建绑定');
    });
    $('runtimeScope').value = activeScope;
    const binding = scope();
    $('runtimeScopeDescription').textContent = binding ? `${context(activeScope)} · ${binding.enabled ? '已启用' : '已停用'} · ${[binding.allowWrites && '写入', binding.allowExecution && '执行', binding.allowGit && 'Git'].filter(Boolean).join(' / ') || '仅自主读取'}${binding.worktreeOnly ? ' · 仅隔离工作目录写入' : ''}` : '先绑定一台设备与一个已有项目。';
    const device = devices.find(item => item.id === binding?.deviceId);
    if (binding && (!device || !device.projects?.some(project => project.id === binding.projectId))) $('runtimeScopeDescription').textContent += ' · 设备或项目当前不可用，请检查设备设置';
    // The management form may be open while a different project's request finishes.
    $('runtimeScopeSave').disabled = scopeBusy || syncFailed;
    $('runtimeTimerSubmit').disabled = timerBusy || !ready();
  }
  function renderBindingChoices(deviceId = field(scopeForm, 'deviceId').value, projectId = field(scopeForm, 'projectId').value) {
    options(field(scopeForm, 'deviceId'), devices.filter(item => !item.assistSessionId).map(item => [item.id, `${item.name}${item.online ? '' : '（离线）'}`]), '选择已有设备', deviceId);
    const device = devices.find(item => item.id === field(scopeForm, 'deviceId').value && !item.assistSessionId);
    options(field(scopeForm, 'projectId'), (device?.projects ?? []).map(item => [item.id, `${item.name || item.id} · ${item.id}`]), '选择已有项目', projectId);
  }
  function editScope(scopeKey) {
    const binding = state?.scopes.find(item => item.scopeKey === scopeKey);
    field(scopeForm, 'scopeKey').value = binding?.scopeKey ?? '';
    field(scopeForm, 'scopeKey').readOnly = !!binding;
    for (const name of ['enabled', 'allowWrites', 'allowExecution', 'allowGit', 'worktreeOnly']) field(scopeForm, name).checked = binding ? binding[name] : ['enabled', 'worktreeOnly'].includes(name);
    renderBindingChoices(binding?.deviceId ?? '', binding?.projectId ?? ''); scopeDirty = false; suggestedScopeKey = '';
    status('runtimeScopeFormStatus');
  }
  function approvalCard(approval, inline = false) {
    const prefix = inline ? 'approval-inline' : 'approval';
    const card = node('article', '', 'runtime-approval-card'); card.dataset.approvalId = approval.id; card.dataset.runtimeKey = `${prefix}-card:${approval.id}`; card.tabIndex = -1;
    const details = approvalDetails(approval);
    const caption = approval.decision === 'approved' ? '已批准' : approval.decision === 'rejected' ? '已拒绝' : ({ pending: '需确认', expired: '已过期', resolved: '已处理', executing: '执行中', executed: '已执行' })[approval.state] ?? '操作确认';
    const heading = node('div', '', 'runtime-card-heading'); heading.append(node('h4', details.toolName), node('span', caption, `runtime-pill${approval.state === 'pending' ? ' is-warning' : ''}`));
    card.append(heading, node('p', context(approval.scopeKey), 'runtime-meta'), node('p', details.riskReason || '请核对本次操作的准确参数。', 'runtime-risk'));
    if (!inline) card.append(action('查看关联会话', () => void openSession(approval.sessionId, true, approval.scopeKey), `approval-session:${approval.id}`));
    for (const part of approvalPreview(approval)) card.append(node('p', part.label, 'runtime-meta'), previewNode(part));
    const args = node('details'); args.append(node('summary', '准确工具参数'), previewNode({ text: jsonText(details.toolArgs) })); card.append(args);
    const expiry = node('p', '', 'runtime-expiry'); expiry.dataset.approvalExpiry = approval.id;
    const error = node('p', approvalErrors.get(approval.id) ?? '', 'runtime-error'); error.dataset.approvalError = approval.id; error.setAttribute('role', 'alert');
    const actions = node('div', '', 'runtime-actions');
    for (const [decision, label] of [['approved', '批准这次操作'], ['rejected', '拒绝']]) {
      const button = action(label, () => void resolveApproval(approval.id, decision), `${prefix}:${approval.id}:${decision}`, decision === 'rejected');
      button.dataset.approvalDecision = approval.id; actions.append(button);
    }
    card.append(expiry, error, actions); return card;
  }
  function renderApprovals() {
    // Include standalone/timer approvals, which do not belong to a persistent work.
    const approvals = state.approvals.filter(item => ['pending', 'expired'].includes(item.state));
    changed('approvals', [approvals, [...resolving], [...decisions], [...approvalErrors], syncFailed], () => {
      const target = $('runtimeApprovals'); target.replaceChildren();
      if (!approvals.length) return empty(target, '当前没有待批准操作。');
      for (const approval of approvals) target.append(approvalCard(approval));
    });
    tickApprovals();
  }
  function tickApprovals() {
    if (!state) return;
    for (const card of root.querySelectorAll('[data-approval-id]')) {
      const approval = state.approvals.find(item => item.id === card.dataset.approvalId); if (!approval) continue;
      const availability = approvalAvailability(approval, now(), resolving.has(approval.id) || decisions.has(approval.id));
      card.querySelector('[data-approval-expiry]').textContent = decisions.has(approval.id) ? `已${decisions.get(approval.id) === 'approved' ? '批准' : '拒绝'}，等待同步记录` : `TTL · ${availability.label} · 到期 ${timestamp(approval.expiresAt)}`;
      card.querySelector('[data-approval-error]').textContent = approvalErrors.get(approval.id) ?? '';
      for (const button of card.querySelectorAll('[data-approval-decision]')) { button.disabled = syncFailed || !availability.canResolve; button.setAttribute('aria-busy', String(resolving.has(approval.id))); }
      card.classList.toggle('is-expired', approval.state === 'expired' || approval.state === 'pending' && !availability.remainingMs);
    }
    $('runtimeApprovalCount').textContent = String(state.approvals.filter(approval => approvalAvailability(approval, now()).remainingMs > 0 && !decisions.has(approval.id)).length);
  }
  async function resolveApproval(id, decision) {
    const approval = state.approvals.find(item => item.id === id);
    if (syncFailed || !approval || decisions.has(id) || !approvalAvailability(approval, now(), resolving.has(id)).canResolve) return;
    resolving.add(id); approvalErrors.delete(id); renderApprovals(); renderThread();
    try {
      await api(`/api/runtime/approvals/${encodeURIComponent(id)}/resolve`, { decision });
      stateRevision++; decisions.set(id, decision); notify(decision === 'approved' ? '已批准本次操作。' : '已拒绝本次操作。');
      void refresh(true).catch(() => {});
    } catch (error) {
      approvalErrors.set(id, runtimeErrorMessage(error));
      if (['approval_expired', 'approval_consumed'].includes(error.code)) void refresh(true).catch(() => {});
    } finally { resolving.delete(id); renderApprovals(); renderThread(); }
  }
  function currentSession() {
    if (!selectedSession) return;
    const latest = replySession(state, selectedSession, selectedSession.id, selectedSession.scopeKey) ?? selectedSession;
    return { ...latest, messages: selectedSession.messages, loading: selectedSession.loading, failed: selectedSession.failed, readError: selectedSession.readError };
  }
  function renderSessions() {
    const sessions = state.sessions.map(item => ({ ...item, scopeLabel: context(item.scopeKey) }));
    const groups = agentSessionGroups(sessions, state.events, $('runtimeHistorySearch').value, now());
    $('runtimeHistoryStatus').textContent = syncFailed ? '同步中断 · 显示上次记录' : `${state.sessions.length} 条会话记录 · 只读查看`;
    changed('history-sessions', [groups, selectedSession?.id], () => {
      const target = $('runtimeHistorySessions'); target.replaceChildren();
      if (!groups.length) return empty(target, '没有找到匹配的会话记录。');
      for (const group of groups) {
        const section = node('section'); section.append(node('h4', group.label));
        for (const session of group.sessions) {
          const button = action('', () => void openSession(session.id, true, session.scopeKey), `history-session:${session.id}`);
          button.className = 'runtime-history-session'; button.dataset.historySession = session.id;
          button.setAttribute('aria-current', String(selectedSession?.id === session.id));
          button.append(node('strong', agentSessionTitle(session, state.events)), node('span', `${session.scopeLabel} · ${labels[session.status] ?? session.status}`, 'runtime-meta'));
          section.append(button);
        }
        target.append(section);
      }
    });
  }
  function turnNode(turn) {
    if (turn.role === 'approval') { const wrapper = node('article', '', 'runtime-history-turn is-approval'); wrapper.append(approvalCard(turn.approval, true)); return wrapper; }
    const card = node('article', '', `runtime-history-turn is-${turn.role}`);
    card.append(node('strong', ({ user: '操作者', assistant: '本地 Agent', tool: '工具结果', error: '执行失败' })[turn.role] ?? '消息'));
    if (turn.status || turn.harness || turn.access) card.append(node('p', [labels[turn.status], turn.harness && harnessLabel(turn.harness), accessLabel(turn.access)].filter(Boolean).join(' · '), 'runtime-meta'));
    card.append(node('div', turn.text, 'runtime-event-text'));
    for (const call of turn.toolCalls ?? []) { const detail = node('details'); detail.append(node('summary', `工具调用 · ${call.name}`), previewNode({ text: jsonText(call.args) })); card.append(detail); }
    if (turn.toolCallId) card.append(node('small', `调用 ID · ${turn.toolCallId}`, 'runtime-meta'));
    if (turn.diffStat) { const detail = node('details'); detail.append(node('summary', '变更统计'), previewNode({ text: turn.diffStat })); card.append(detail); }
    return card;
  }
  function renderThread() {
    const session = currentSession();
    $('runtimeHistoryTitle').textContent = session ? agentSessionTitle(session, state?.events) : '选择一条历史会话';
    $('runtimeHistorySubtitle').textContent = session ? `${context(session.scopeKey)} · ${labels[session.status] ?? '状态未上报'} · 更新 ${timestamp(session.updatedAt)}` : '新交办和后续修改在工作空间中继续。';
    const turns = agentThreadTurns({ session, events: state?.events, outbox: state?.outbox, approvals: state?.approvals, scopeKey: session?.scopeKey ?? '' });
    changed('history-thread', [session, turns, [...resolving], [...decisions], [...approvalErrors], syncFailed], () => {
      const target = $('runtimeHistoryThread'); target.dataset.historySession = session?.id ?? ''; target.setAttribute('aria-busy', String(!!session?.loading)); target.replaceChildren();
      if (!session) return empty(target, '选择会话后查看已有记录。');
      const facts = node('dl', '', 'runtime-session-facts'), details = sessionFacts(session, state?.events);
      if (!details.some(fact => fact.label === '模型')) details.splice(1, 0, { label: '模型', text: '尚未上报' });
      for (const fact of details) facts.append(node('dt', fact.label), node('dd', fact.text));
      target.append(facts);
      if (session.loading) target.append(node('p', '正在读取会话…', 'runtime-meta'));
      if (session.failed) { const error = node('p', session.readError, 'runtime-error'); error.setAttribute('role', 'alert'); target.append(error, action('重新读取会话', () => void openSession(session.id, false, session.scopeKey), `history-session-retry:${session.id}`)); }
      else if (!turns.length && !session.loading) target.append(node('p', '此会话尚无可显示的对话记录。', 'runtime-empty'));
      for (const turn of turns) target.append(turnNode(turn));
    });
    tickApprovals();
  }
  async function openSession(id, focus = true, scopeKey = activeScope) {
    onOpenHistory(); $('runtimeHistory').open = true;
    const request = ++sessionRequest, readRevision = ++readSequence, current = state?.sessions.find(item => item.id === id && item.scopeKey === scopeKey);
    selectedSession = { ...current, id, scopeKey, readRevision, loading: true };
    if (state) { renderSessions(); renderThread(); }
    if (focus) $('runtimeHistoryTitle').focus({ preventScroll: true });
    try {
      const response = sessionPointer(await api(`/api/runtime/sessions/${encodeURIComponent(id)}`));
      if (request !== sessionRequest) return;
      if (response.id !== id || response.scopeKey !== scopeKey) throw new Error('会话记录与所选项目不匹配。');
      const inspected = { ...response, readRevision }, latest = replySession(state, inspected, id, scopeKey);
      selectedSession = { ...latest, messages: response.messages, readRevision: latest === inspected ? readRevision : state.readRevision, loading: false };
    } catch (error) { if (request === sessionRequest) selectedSession = { ...selectedSession, loading: false, failed: true, readError: runtimeErrorMessage(error) }; }
    finally { if (request === sessionRequest) { renderSessions(); renderThread(); } }
  }
  function currentMemoryPath() { return memoryPaths.get(activeScope) ?? 'MEMORY.md'; }
  function draftFor(scopeKey = activeScope, path = currentMemoryPath()) {
    const key = `${scopeKey}\0${path}`;
    if (!memoryDrafts.has(key)) memoryDrafts.set(key, { content: '', baseline: '', revision: 0, loaded: false, attempted: false, loading: false, saving: false, message: '', error: false });
    return memoryDrafts.get(key);
  }
  function renderMemory() {
    const path = currentMemoryPath(), draft = draftFor(), dirty = draft.content !== draft.baseline, archive = path.split('/')[0].toLowerCase() === 'archives';
    const editor = $('runtimeMemoryContent');
    if ($('runtimeMemoryPath').value !== path && document.activeElement !== $('runtimeMemoryPath')) $('runtimeMemoryPath').value = path;
    if (editor.value !== draft.content) editor.value = draft.content;
    editor.disabled = !activeScope || !draft.loaded || draft.loading || draft.saving; editor.readOnly = archive;
    $('runtimeMemoryDirty').hidden = !dirty;
    const stats = memoryStats(draft.content); $('runtimeMemoryStats').textContent = `${stats.lines} 行 · ${stats.bytes} B${path === 'MEMORY.md' ? ' · 上限 200 行 / 25 KiB' : ''}`;
    status('runtimeMemoryStatus', !activeScope ? '选择项目后查看共享记忆。' : draft.message, draft.error);
    $('runtimeMemorySave').disabled = syncFailed || !activeScope || !draft.loaded || !dirty || draft.loading || draft.saving || archive;
    $('runtimeMemoryReload').disabled = !activeScope || draft.loading || draft.saving;
    $('runtimeMemoryPath').disabled = !activeScope; $('runtimeMemoryOpen').querySelector('button').disabled = !activeScope;
    $('runtimeMemoryNew').disabled = !activeScope; $('runtimeMemoryFiles').disabled = !activeScope;
    changed('memory-files', [activeScope, path, memoryFiles.get(activeScope)], () => options($('runtimeMemoryFiles'), (memoryFiles.get(activeScope) ?? []).map(file => [file.path, `${file.path} · ${file.bytes} B`]), '选择文件…', path));
    if (activeScope && !draft.attempted && !draft.loading) void loadMemory();
  }
  async function loadMemory(force = false) {
    if (!activeScope) return;
    const scopeKey = activeScope, path = currentMemoryPath(), draft = draftFor(scopeKey, path);
    if (draft.loading || draft.saving || !force && draft.content !== draft.baseline) return;
    draft.loading = true; draft.attempted = true; draft.message = '正在读取 Server 记忆镜像…'; draft.error = false;
    const request = { scopeKey, path, revision: draft.revision }; renderMemory();
    try {
      const response = await api(`/api/runtime/memory?${new URLSearchParams({ scopeKey, path })}`);
      if (typeof response.content !== 'string' || response.path && response.path !== path) throw new Error('记忆文件响应无效。');
      memoryFiles.set(scopeKey, Array.isArray(response.files) ? response.files.filter(file => typeof file.path === 'string') : []);
      if (!shouldApplyMemoryResponse(request, { scopeKey: activeScope, path: currentMemoryPath(), revision: draft.revision })) { draft.attempted = false; return; }
      draft.content = draft.baseline = response.content; draft.loaded = true; draft.message = '已读取 Server 记忆镜像。';
    } catch (error) {
      if (request.revision !== draft.revision) return;
      if (error.status === 404 && error.code === 'memory_not_found' && !draft.loaded) { draft.loaded = true; draft.baseline = null; draft.message = 'Server 镜像尚无此文件，保存后可在 Server 创建。'; }
      else { draft.message = runtimeErrorMessage(error); draft.error = true; }
    } finally { draft.loading = false; renderMemory(); }
  }
  async function saveMemory() {
    const scopeKey = activeScope, path = currentMemoryPath(), draft = draftFor(scopeKey, path), content = draft.content;
    if (syncFailed || !scopeKey || !draft.loaded || draft.loading || draft.saving || content === draft.baseline) return;
    try { validateMemory(content, path, state?.limits); } catch (error) { draft.message = error.message; draft.error = true; renderMemory(); return; }
    draft.saving = true; draft.message = '正在保存 Server 记忆镜像…'; draft.error = false; renderMemory();
    try {
      await api('/api/runtime/memory', { scopeKey, path, content });
      draft.baseline = content; draft.message = 'Server 记忆镜像已保存。';
      const files = memoryFiles.get(scopeKey) ?? [], updated = { path, bytes: memoryStats(content).bytes, updatedAt: now() };
      memoryFiles.set(scopeKey, [...files.filter(file => file.path !== path), updated]);
    } catch (error) { draft.message = runtimeErrorMessage(error); draft.error = true; }
    finally { draft.saving = false; renderMemory(); }
  }
  function renderTimers() {
    const timers = state.timers.filter(item => item.scopeKey === activeScope);
    changed('timers', [activeScope, timers, [...timerMutations], [...timerErrors], syncFailed], () => {
      const target = $('runtimeTimers'); target.replaceChildren();
      if (!timers.length) return empty(target, '当前项目没有定时计划。');
      for (const timer of timers) {
        const card = node('article', '', 'runtime-timer-card'); card.dataset.runtimeKey = `timer-card:${timer.id}`; card.tabIndex = -1;
        const heading = node('div', '', 'runtime-card-heading'); heading.append(node('h4', ({ follow_up: '后续唤醒', dreaming: '夜间整理', schedule: '定时计划' })[timer.kind] ?? timer.kind), node('span', timer.enabled ? '已启用' : '已暂停', 'runtime-pill'));
        card.append(heading, node('p', timer.prompt, 'runtime-event-text'), node('p', `${timer.cronExpr ? `Cron ${timer.cronExpr}` : timer.intervalSec ? `每 ${timer.intervalSec} 秒` : '一次执行'} · ${timer.enabled ? '下次' : '计划时间（已暂停）'} ${timestamp(timer.nextRunAt)}`, 'runtime-meta'));
        if (timer.precheck) card.append(previewNode({ text: `变化探测：${jsonText(timer.precheck)}` }), node('p', `上次探测指纹 · ${timer.lastHash || '尚未探测'}`, 'runtime-meta'));
        if (timer.followupDepth) card.append(node('p', `连续后续唤醒 · ${timer.followupDepth} 次`, 'runtime-meta'));
        if (timer.sessionId) card.append(action('查看关联会话', () => void openSession(timer.sessionId, true, timer.scopeKey), `timer-session:${timer.id}`));
        const actions = node('div', '', 'runtime-actions');
        actions.append(action(timer.enabled ? '暂停' : '启用', () => void mutateTimer(timer.id, false), `timer-toggle:${timer.id}`), action('删除', () => void mutateTimer(timer.id, true), `timer-delete:${timer.id}`, true));
        for (const button of actions.children) { button.disabled = syncFailed || timerMutations.has(timer.id); button.setAttribute('aria-busy', String(timerMutations.has(timer.id))); }
        const error = node('p', timerErrors.get(timer.id) ?? '', 'runtime-error'); error.setAttribute('role', 'alert');
        card.append(actions, error); target.append(card);
      }
    });
  }
  async function mutateTimer(id, remove) {
    if (syncFailed || timerMutations.has(id)) return;
    const timer = state.timers.find(item => item.id === id); if (!timer) return;
    const enabled = !timer.enabled;
    timerMutations.add(id); timerErrors.delete(id); renderTimers();
    try {
      if (remove && !await ask({ title: '删除定时器？', description: timer.prompt, confirmLabel: '删除定时器', danger: true })) return;
      if (syncFailed || !state.timers.some(item => item.id === id)) return;
      await api(`/api/runtime/timers/${encodeURIComponent(id)}`, remove ? undefined : { enabled }, remove ? { method: 'DELETE' } : undefined);
      stateRevision++;
      state.timers = remove ? state.timers.filter(item => item.id !== id) : state.timers.map(item => item.id === id ? { ...item, enabled } : item);
      void refresh(true).catch(() => {});
    } catch (error) { timerErrors.set(id, runtimeErrorMessage(error)); }
    finally { timerMutations.delete(id); renderTimers(); }
  }
  function renderOutbox() {
    const items = state.outbox.slice().sort((a, b) => b.createdAt - a.createdAt);
    changed('outbox', items, () => {
      const target = $('runtimeOutbox'); target.replaceChildren();
      if (!items.length) return empty(target, '尚无通知回执。');
      for (const item of items) {
        const card = node('article', '', 'runtime-outbox-card'), payload = item.payload ?? {};
        card.append(node('p', `${context(item.scopeKey)} · ${item.channel} · ${labels[item.status] ?? item.status}`, 'runtime-meta'), node('p', payload.text ?? payload.message ?? payload.title ?? jsonText(payload), 'runtime-event-text'));
        card.append(node('p', `创建 ${timestamp(item.createdAt)}${item.status === 'sent' ? ` · 回执 ${timestamp(item.sentAt)}` : ['queued', 'sending'].includes(item.status) ? ` · 下次尝试 ${timestamp(item.nextAttemptAt)}` : ''}`, 'runtime-meta'));
        if (item.error) card.append(node('p', `${item.error} · 重试 ${item.retryCount} 次`, 'runtime-error'));
        target.append(card);
      }
    });
  }
  function render() {
    if (!state) return;
    const configuration = syncFailed ? { tone: 'warning', label: '等待重新同步', description: '无法确认当前执行状态，草稿已保留。' } : runtimeStatus(state);
    $('runtimeStatus').textContent = configuration.label; $('runtimeStatus').className = `runtime-pill is-${configuration.tone}`; $('runtimeStatus').title = configuration.description;
    $('runtimeSynced').textContent = `已同步 ${timestamp(lastSync)} · 管理页面可见时每 5 秒刷新`;
    renderScopes(); renderApprovals(); renderSessions(); renderThread(); renderTimers(); renderOutbox(); renderMemory();
    changed('limits', state.limits, () => {
      $('runtimeLimits').replaceChildren();
      for (const [key, caption, unit] of [['maxTurnsPerRun', '每次运行轮数', ''], ['maxFollowupsChain', '连续后续唤醒', ' 次'], ['maxRunsPerHour', '每项目每小时启动', ' 次'], ['hourlyScopeTokenCap', '每项目每小时', ' token'], ['runTimeoutMs', '单次超时', ' ms'], ['deferredApprovalTtlMs', '默认批准有效期', ' ms']]) if (state.limits[key] !== undefined) $('runtimeLimits').append(node('dt', caption), node('dd', `${state.limits[key]}${unit}`));
    });
  }
  function schedule() { clearTimeout(pollTimer); if (visible && !document.hidden && initialized) pollTimer = setTimeout(() => void refresh().catch(() => {}), 5000); }
  async function refresh(fresh = false) {
    if (!visible || document.hidden || !initialized) return;
    if (fresh && inFlight) { await inFlight.catch(() => {}); return refresh(); }
    if (!inFlight) inFlight = (async () => {
      const revision = stateRevision, readRevision = ++readSequence; $('runtimeRetry').disabled = true;
      try {
        const next = await api('/api/runtime/state');
        if (!next || !['scopes', 'events', 'sessions', 'approvals', 'timers', 'outbox'].every(key => Array.isArray(next[key])) || !next.limits) throw new Error('执行状态响应无效，请检查 Server 版本。');
        if (revision !== stateRevision) return;
        state = { ...next, readRevision }; syncFailed = false;
        lastSync = Date.now(); serverOffset = typeof next.serverTime === 'number' && Number.isFinite(next.serverTime) ? next.serverTime - lastSync : 0;
        if (selectAfterRefresh && selectAfterRefresh.revision !== scopeRevision) selectAfterRefresh = undefined;
        const desiredScopeExists = state.scopes.some(item => item.scopeKey === selectAfterRefresh?.scopeKey);
        selectScope(desiredScopeExists ? selectAfterRefresh.scopeKey : state.scopes.some(item => item.scopeKey === activeScope) ? activeScope : state.scopes.find(item => item.enabled)?.scopeKey ?? state.scopes[0]?.scopeKey ?? '');
        if (desiredScopeExists) selectAfterRefresh = undefined;
        for (const id of decisions.keys()) if (!state.approvals.some(item => item.id === id && item.state === 'pending' && item.decision == null)) decisions.delete(id);
        $('runtimeError').hidden = true; $('runtimeRetry').hidden = true; render();
      } catch (error) {
        syncFailed = true; $('runtimeRetry').hidden = false; $('runtimeError').hidden = false;
        $('runtimeError').textContent = `${runtimeErrorMessage(error)}${lastSync ? ' 当前显示上次同步的记录。' : ''}`;
        if (state) render(); else $('runtimeStatus').textContent = '执行设置未同步';
        throw error;
      }
    })().finally(() => { inFlight = undefined; $('runtimeRetry').disabled = false; schedule(); });
    return inFlight;
  }
  function setVisible(next) {
    visible = next; $('runtimeManagementState').hidden = !visible; clearTimeout(pollTimer); clearInterval(clockTimer);
    if (visible && !document.hidden) { clockTimer = setInterval(tickApprovals, 1000); void refresh().catch(() => {}); }
  }
  function update(snapshot) {
    devices = snapshot.devices ?? [];
    if (!scopeBusy) changed('binding-choices', devices.map(item => [item.id, item.name, item.online, item.assistSessionId, item.projects]), () => renderBindingChoices());
    if (state) render();
    if (!initialized) { initialized = true; void Promise.resolve(pushControls.refresh()).catch(error => notify(error.message, true)); if (visible) void refresh().catch(() => {}); }
  }
  function openScopes() { $('runtimeScopeSetup').open = true; $('runtimeManageScopes').setAttribute('aria-expanded', 'true'); $('runtimeScopeEdit').focus(); }
  $('runtimeScope').addEventListener('change', () => { selectScope($('runtimeScope').value); render(); });
  $('runtimeHistorySearch').addEventListener('input', () => { if (state) renderSessions(); });
  $('runtimeRetry').addEventListener('click', () => void refresh(true).catch(() => {}));
  $('runtimeManageScopes').addEventListener('click', () => { $('runtimeScopeSetup').open = !$('runtimeScopeSetup').open; if ($('runtimeScopeSetup').open) $('runtimeScopeEdit').focus(); });
  $('runtimeScopeSetup').addEventListener('toggle', () => $('runtimeManageScopes').setAttribute('aria-expanded', String($('runtimeScopeSetup').open)));
  $('runtimeScopeEdit').addEventListener('change', async () => {
    const selection = $('runtimeScopeEdit').value;
    if (scopeDirty && !await ask({ title: '放弃未保存的项目绑定？', description: '切换后将读取所选项目的设置。', confirmLabel: '放弃修改' })) { $('runtimeScopeEdit').value = field(scopeForm, 'scopeKey').readOnly ? field(scopeForm, 'scopeKey').value : ''; return; }
    editScope(selection);
  });
  scopeForm.addEventListener('input', () => { scopeDirty = true; }); scopeForm.addEventListener('change', () => { scopeDirty = true; });
  $('runtimeScopeDevice').addEventListener('change', () => renderBindingChoices(field(scopeForm, 'deviceId').value, ''));
  $('runtimeScopeProject').addEventListener('change', () => {
    const input = field(scopeForm, 'scopeKey'), deviceId = field(scopeForm, 'deviceId').value, projectId = field(scopeForm, 'projectId').value;
    if (!input.readOnly && deviceId && projectId && (!input.value.trim() || input.value === suggestedScopeKey)) input.value = suggestedScopeKey = `${deviceId}:${projectId}`;
  });
  scopeForm.addEventListener('submit', async event => {
    event.preventDefault(); if (scopeBusy || syncFailed) return;
    let payload;
    try { payload = scopeInput(Object.fromEntries([...scopeForm.querySelectorAll('input,select')].filter(input => input.name).map(input => [input.name, input.type === 'checkbox' ? input.checked : input.value])), devices); }
    catch (error) { status('runtimeScopeFormStatus', error.message, true); return; }
    const selectionRevision = scopeRevision;
    scopeBusy = true; busyForm(scopeForm, true); status('runtimeScopeFormStatus', '正在保存绑定…');
    try {
      await api('/api/runtime/scopes', payload); stateRevision++; scopeDirty = false;
      if (selectionRevision === scopeRevision) selectAfterRefresh = { scopeKey: payload.scopeKey, revision: selectionRevision };
      field(scopeForm, 'scopeKey').readOnly = true; status('runtimeScopeFormStatus', '绑定已保存。');
      await refresh(true).catch(() => status('runtimeScopeFormStatus', '绑定已保存，等待重新同步。'));
      $('runtimeScopeEdit').value = payload.scopeKey;
    } catch (error) { status('runtimeScopeFormStatus', runtimeErrorMessage(error), true); }
    finally { scopeBusy = false; busyForm(scopeForm, false); renderBindingChoices(payload.deviceId, payload.projectId); if (state) renderScopes(); }
  });
  $('runtimeMemoryContent').addEventListener('input', () => { const draft = draftFor(); draft.content = $('runtimeMemoryContent').value; draft.revision++; draft.message = '有未保存的修改。'; draft.error = false; renderMemory(); });
  $('runtimeMemoryOpen').addEventListener('submit', event => { event.preventDefault(); try { memoryPaths.set(activeScope, memoryPath($('runtimeMemoryPath').value)); renderMemory(); } catch (error) { status('runtimeMemoryStatus', error.message, true); } });
  $('runtimeMemoryFiles').addEventListener('change', () => { if (!$('runtimeMemoryFiles').value) return; try { memoryPaths.set(activeScope, memoryPath($('runtimeMemoryFiles').value)); $('runtimeMemoryPath').value = currentMemoryPath(); renderMemory(); } catch (error) { status('runtimeMemoryStatus', error.message, true); } });
  $('runtimeMemorySave').addEventListener('click', () => void saveMemory());
  $('runtimeMemoryNew').addEventListener('click', () => {
    if (!activeScope) return;
    try {
      const path = memoryPath($('runtimeMemoryPath').value), draft = draftFor(activeScope, path); validateMemory('', path, state?.limits);
      if (draft.loaded || (memoryFiles.get(activeScope) ?? []).some(file => file.path === path)) throw new Error('此文件已有记录或草稿，请使用“打开”。');
      memoryPaths.set(activeScope, path); draft.content = ''; draft.baseline = null; draft.loaded = true; draft.attempted = true; draft.revision++;
      draft.message = '新文件草稿，保存后才会写入 Server 记忆镜像。'; draft.error = false; renderMemory(); $('runtimeMemoryContent').focus();
    } catch (error) { status('runtimeMemoryStatus', error.message, true); }
  });
  $('runtimeMemoryReload').addEventListener('click', async () => {
    const scopeKey = activeScope, path = currentMemoryPath(), draft = draftFor(), revision = draft.revision;
    if (draft.content !== draft.baseline && !await ask({ title: '重新读取记忆？', description: '这会丢弃此文件的未保存修改。', confirmLabel: '丢弃并重新读取', danger: true })) return;
    if (scopeKey === activeScope && path === currentMemoryPath() && revision === draft.revision) void loadMemory(true);
  });
  function scheduleMode() { for (const label of timerForm.querySelectorAll('[data-runtime-schedule]')) { const selected = label.dataset.runtimeSchedule === field(timerForm, 'mode').value; label.hidden = !selected; label.querySelector('input').disabled = !selected; label.querySelector('input').required = selected; } }
  $('runtimeTimerMode').addEventListener('change', scheduleMode);
  timerForm.addEventListener('submit', async event => {
    event.preventDefault(); if (timerBusy || !ready()) return;
    let payload;
    try { payload = timerInput({ ...Object.fromEntries(new FormData(timerForm)), scopeKey: activeScope }, now()); }
    catch (error) { status('runtimeTimerStatus', error.message, true); return; }
    const selectionRevision = scopeRevision;
    timerBusy = true; busyForm(timerForm, true); renderScopes(); status('runtimeTimerStatus', '正在创建定时器…');
    try {
      await api('/api/runtime/timers', payload); stateRevision++;
      if (selectionRevision === scopeRevision) { timerForm.reset(); status('runtimeTimerStatus', '定时器已创建。'); }
      else notify(`${payload.scopeKey} · 定时器已创建。`);
      void refresh(true).catch(() => {});
    } catch (error) { if (selectionRevision === scopeRevision) status('runtimeTimerStatus', runtimeErrorMessage(error), true); else notify(`${payload.scopeKey} · ${runtimeErrorMessage(error)}`, true); }
    finally { timerBusy = false; busyForm(timerForm, false); scheduleMode(); if (state) renderScopes(); }
  });
  document.addEventListener('visibilitychange', () => setVisible(visible));
  window.addEventListener('beforeunload', event => { if ([...memoryDrafts.values()].some(draft => draft.content !== draft.baseline)) { event.preventDefault(); event.returnValue = ''; } });
  return { update, setVisible, refresh, openScopes };
}
