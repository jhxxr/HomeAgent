import {
  accessLabel, agentSessionGroups, agentSessionTitle, agentThreadTurns,
  approvalAvailability, approvalDetails, approvalPreview, composerChoices, diffLines, eventInput, eventReceipt, filterComposerModels,
  harnessLabel, jsonText, memoryPath, memoryStats, runtimeStatus,
  replySession, runtimeErrorMessage, safeComposerPreference, scopeInput, sessionFacts, sessionPointer, textValue,
  shouldApplyMemoryResponse, thinkingLabel, timerInput, validateMemory,
} from './runtime-model.js';
import { createPushControls } from './push.js';

const labels = { pending: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消', idle: '空闲', waiting_approval: '等待批准', archived: '已归档', queued: '等待发送', sending: '发送中', sent: '已确认送达', suppressed: '已去重', dead: '发送失败' };
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8640000000000000 ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
const node = (tag, content = '', className = '') => { const item = document.createElement(tag); item.textContent = content; if (className) item.className = className; return item; };
const empty = (target, content) => target.replaceChildren(node('p', content, 'runtime-empty'));
const accessIds = { readonly: 'runtimeAccessReadonly', worktree: 'runtimeAccessWorktree', native_full: 'runtimeAccessFull' };
const composerKey = scopeKey => `homeagent.agent.composer.${scopeKey}`;

/** The dashboard owns authentication and API access; this module never imports it. */
export function createRuntimeConsole({ api, notify, ask }) {
  const $ = id => document.getElementById(id), root = $('console-view-runtime');
  if (!root) return { update() {}, setVisible() {}, refresh: async () => {} };
  const scopeForm = $('runtimeScopeForm'), eventForm = $('runtimeEventForm'), timerForm = $('runtimeTimerForm');
  const eventHarness = $('runtimeEventHarness'), eventModel = $('runtimeEventModel'), eventThinking = $('runtimeEventThinking');
  const eventIsolated = $('runtimeEventIsolated'), accessPill = $('agentAccessPill');
  const accessInputs = Object.entries(accessIds).map(([mode, id]) => [mode, $(id)]).filter(([, input]) => input);
  const modelToggle = $('agentModelToggle'), modelPicker = $('agentModelPicker'), modelSearch = $('agentModelSearch');
  const engineChoices = $('agentEngineChoices'), modelChoices = $('agentModelChoices'), thinkingChoices = $('agentThinkingChoices');
  const accessToggle = $('agentAccessToggle'), accessPicker = $('agentAccessPicker'), accessReason = $('agentAccessReason');
  const composerPolicy = { models: [], scopeEngines: [], thinking: {}, scopeAccess: {} }, composerPreferences = new Map();
  let composerPreference = {}, accessNoticeRevision = -1, nativeContext = '', openComposerPicker = '';
  let eventConfirming = false, composerRevision = 0, visibilityRevision = 0, viewActive = false, eligibilitySignature = '';
  const pushControls = createPushControls({ api, notify });
  const field = (form, name) => form.elements.namedItem(name);
  const signatures = new Map(), resolving = new Set(), decisions = new Map(), approvalErrors = new Map();
  const timerMutations = new Set(), timerErrors = new Map(), memoryDrafts = new Map(), memoryPaths = new Map(), memoryFiles = new Map(), formDisabled = new WeakMap(), optimisticEvents = new Map();
  let state, devices = [], initialized = false, visible = false, inFlight, pollTimer, clockTimer;
  let activeScope = '', serverOffset = 0, lastSync = 0, scopeBusy = false, eventBusy = false, timerBusy = false, scopeDirty = false;
  let selectedSession, sessionRequest = 0, eventDraft, queuedEvent, scopeRevision = 0, selectAfterRefresh, suggestedScopeKey = '';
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
    if (part.format === 'diff') {
      for (const line of diffLines(part.text)) preview.append(node('span', `${line.text}\n`, `runtime-diff-line is-${line.kind}`));
    } else preview.textContent = part.text;
    return preview;
  }
  function sessionDetails(session) {
    const disclosure = node('details', '', 'agent-session-details'), facts = node('dl', '', 'runtime-session-facts');
    const details = sessionFacts(session, state?.events);
    if (!details.some(fact => fact.label === '模型')) details.splice(1, 0, { label: '模型', text: '尚未上报' });
    for (const fact of details) facts.append(node('dt', fact.label), node('dd', fact.text));
    disclosure.append(node('summary', '会话详情'), facts); return disclosure;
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
    if (activeScope !== scopeKey) {
      resetNativeAccess(); closeComposerPicker();
      activeScope = scopeKey; scopeRevision++; composerRevision++; selectedSession = undefined; queuedEvent = undefined; sessionRequest++;
      $('runtimeEventSession').value = ''; eventIsolated.checked = true;
      composerPreference = restoreComposerPreference(scopeKey);
      const harness = textValue(composerPreference.harness);
      eventHarness.value = [...eventHarness.options].some(option => option.value === harness) ? harness : '';
      status('runtimeEventStatus'); status('runtimeTimerStatus');
    }
  }
  function renderScopes() {
    changed('scope-options', state.scopes.map(item => [item.scopeKey, context(item.scopeKey), item.enabled]), () => {
      options($('runtimeScope'), state.scopes.map(item => [item.scopeKey, `${item.scopeKey} · ${context(item.scopeKey)}${item.enabled ? '' : '（已停用）'}`]), state.scopes.length ? null : '尚未绑定范围', activeScope);
      options($('runtimeScopeEdit'), state.scopes.map(item => [item.scopeKey, item.scopeKey]), '新建绑定');
    });
    $('runtimeScope').value = activeScope;
    const binding = scope();
    $('runtimeScopeDescription').textContent = binding ? `${context(activeScope)} · ${binding.enabled ? '已启用' : '已停用'} · ${[binding.allowWrites && '写入', binding.allowExecution && '执行', binding.allowGit && 'Git'].filter(Boolean).join(' / ') || '仅自主读取'}${binding.worktreeOnly ? ' · 仅 worktree 写入' : ''}` : '先绑定一台设备与一个已有项目。';
    const device = devices.find(item => item.id === binding?.deviceId);
    if (binding && (!device || !device.projects?.some(project => project.id === binding.projectId))) $('runtimeScopeDescription').textContent += ' · 设备或项目当前不可用，请检查设备设置';
    $('runtimeScope').disabled = eventBusy || timerBusy;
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
  function restoreComposerPreference(scopeKey) {
    if (!scopeKey) return {};
    if (composerPreferences.has(scopeKey)) return safeComposerPreference(composerPreferences.get(scopeKey));
    try { return safeComposerPreference(JSON.parse(localStorage.getItem(composerKey(scopeKey)))); }
    catch { return {}; /* Storage is optional in private sessions. */ }
  }
  function resetNativeAccess() {
    if (composerPreference.access === 'native_full') {
      composerPreference = { ...composerPreference, access: safeComposerPreference(composerPreferences.get(activeScope)).access };
      composerRevision++;
    }
    nativeContext = '';
  }
  function nativeSelectionContext(choices) {
    return JSON.stringify([activeScope, $('runtimeEventSession').value, choices.engine.effective, scope()]);
  }
  function composerSettings(preference = composerPreference) {
    const sessionId = $('runtimeEventSession').value, session = replySession(state, selectedSession, sessionId, activeScope), binding = scope();
    const nativeReady = ready() && !binding?.worktreeOnly && ['allowWrites', 'allowExecution', 'allowGit'].every(key => binding?.[key] !== false);
    const access = composerPolicy.scopeAccess[activeScope];
    return composerChoices({ models: composerPolicy.models, scopeKey: activeScope, scopeEngines: composerPolicy.scopeEngines,
      scopeAccess: !nativeReady && Array.isArray(access) ? access.filter(mode => mode !== 'native_full') : access,
      harness: eventHarness.value, sessionId, sessions: session ? [session] : [], preference });
  }
  function renderComposerPicker(choices) {
    const { engine, models, thinking, access } = choices, disabled = eventBusy || !activeScope;
    if (engineChoices) {
      if (!engineChoices.querySelector('[data-agent-engine]')) {
        for (const value of ['', 'claude', 'codex', 'pi']) {
          const button = action(value ? harnessLabel(value) : '默认 / 沿用会话', () => selectEngine(value));
          button.dataset.agentEngine = value; button.dataset.runtimeKey = `composer-engine:${value}`; engineChoices.append(button);
        }
      }
      for (const button of engineChoices.querySelectorAll('[data-agent-engine]')) {
        const value = button.dataset.agentEngine;
        button.type = 'button'; button.setAttribute('aria-pressed', String(value === engine.value));
        button.disabled = disabled || !!value && !!engine.harnesses && !engine.harnesses.includes(value);
        button.title = value && engine.harnesses && !engine.harnesses.includes(value) ? '当前 Runner 未安装此引擎。' : '';
      }
    }
    if (modelToggle) {
      const caption = `${engine.effective ? harnessLabel(engine.effective) : '默认 / 沿用会话'} · ${models.currentLabel} · 思考 ${thinkingLabel(thinking.value) || '默认'}`;
      if (modelToggle.textContent !== caption) modelToggle.textContent = caption;
      modelToggle.disabled = disabled;
    }
    if (modelSearch) modelSearch.disabled = disabled;
    if (modelChoices) changed('composer-model-picker', [models, modelSearch?.value, disabled], () => {
      const result = filterComposerModels(models.options, modelSearch?.value);
      modelChoices.replaceChildren();
      const add = (value, label, provider, selected) => {
        const button = action('', () => updateComposerPreference({ model: value }));
        button.className = 'agent-model-choice'; button.dataset.agentModel = value; button.dataset.runtimeKey = `composer-model:${value}`;
        button.setAttribute('aria-pressed', String(selected)); button.disabled = disabled;
        button.append(node('span', label, 'agent-model-name'), node('span', provider, 'agent-model-provider'));
        if (selected) { const check = node('span', '✓', 'agent-choice-check'); check.setAttribute('aria-hidden', 'true'); button.append(check); }
        modelChoices.append(button);
      };
      add('', models.defaultLabel, '使用 CLI 默认或沿用当前会话', !models.selected);
      for (const model of result) add(model.value, model.label, model.provider === harnessLabel(model.harness) ? model.provider : `${harnessLabel(model.harness)} · ${model.provider}`, model.value === models.selected?.value);
      if (!result.length) modelChoices.append(node('p', modelSearch?.value.trim() ? '没有匹配的模型。' : models.options.length ? '没有匹配的模型。' : '此 Runner 未提供可选模型，使用 CLI 默认或沿用会话。', 'runtime-meta'));
    });
    if (thinkingChoices) changed('composer-thinking-picker', [thinking, disabled], () => {
      thinkingChoices.replaceChildren();
      for (const [value, label] of [['', '默认'], ...thinking.options]) {
        const button = action(label, () => updateComposerPreference({ thinking: value }));
        button.className = 'agent-thinking-choice'; button.dataset.agentThinking = value; button.dataset.runtimeKey = `composer-thinking:${value}`;
        button.setAttribute('aria-pressed', String(value === thinking.value)); button.disabled = disabled || value !== '' && thinking.disabled;
        thinkingChoices.append(button);
      }
      if (thinking.disabled) thinkingChoices.append(node('p', '当前引擎或模型使用 CLI 默认思考设置。', 'runtime-meta'));
    });
    if (accessToggle) {
      const caption = accessLabel(access.value);
      if (accessToggle.textContent !== caption) accessToggle.textContent = caption;
      accessToggle.disabled = disabled; accessToggle.classList.toggle('is-native-full', access.value === 'native_full');
    }
    if (accessReason) accessReason.textContent = access.nativeReason;
  }
  function renderComposer() {
    let choices = composerSettings();
    if (composerPreference.access === 'native_full' && (!viewActive || !choices.access.allowed.includes('native_full') || nativeContext !== nativeSelectionContext(choices))) {
      resetNativeAccess(); choices = composerSettings();
    }
    const { engine, models, access, fallbackNotice } = choices;
    composerPolicy.thinking = choices.thinking;
    if (eventModel) {
      changed('composer-models', [models.grouped, models.options, models.defaultLabel], () => {
        options(eventModel, [], models.defaultLabel, '');
        const groups = new Map();
        for (const model of models.options) {
          if (models.grouped && !groups.has(model.harness)) {
            const group = node('optgroup'); group.setAttribute('label', harnessLabel(model.harness));
            groups.set(model.harness, group); eventModel.append(group);
          }
          const option = node('option', model.label); option.value = model.value;
          (groups.get(model.harness) ?? eventModel).append(option);
        }
      });
      const value = models.selected?.value ?? '';
      if (eventModel.value !== value) eventModel.value = value;
      eventModel.disabled = eventBusy || !activeScope;
    }
    if (eventThinking) {
      const { options: levels, value, disabled } = composerPolicy.thinking;
      changed('composer-thinking', levels, () => options(eventThinking, levels, '默认', value));
      if (eventThinking.value !== value) eventThinking.value = value;
      eventThinking.disabled = eventBusy || !activeScope || disabled;
    }
    for (const option of eventHarness.options) option.disabled = !!option.value && !!engine.harnesses && !engine.harnesses.includes(option.value);
    for (const [mode, input] of accessInputs) {
      input.checked = mode === access.value;
      input.disabled = eventBusy || !activeScope || !access.allowed.includes(mode);
      if (mode === 'native_full') input.title = access.nativeReason;
    }
    // Revocation stays downgraded during this visit even if a later poll restores a grant.
    if (fallbackNotice && activeScope) {
      composerPreference = { ...composerPreference, access: access.value };
      composerRevision++;
      if (accessNoticeRevision !== scopeRevision && !eventBusy) {
        accessNoticeRevision = scopeRevision; status('runtimeEventStatus', fallbackNotice);
      }
    }
    const continuation = !!$('runtimeEventSession').value;
    if (!continuation && scope()?.worktreeOnly) eventIsolated.checked = true;
    eventIsolated.disabled = eventBusy || continuation || !!scope()?.worktreeOnly;
    if (accessPill) {
      accessPill.hidden = !activeScope;
      accessPill.textContent = activeScope ? accessLabel(access.value) : '';
      accessPill.className = access.value === 'native_full' ? 'runtime-pill is-warning' : 'runtime-pill';
    }
    const eligibility = JSON.stringify([ready(), scope(), engine, access.allowed, $('runtimeEventSession').value,
      replySession(state, selectedSession, $('runtimeEventSession').value, activeScope)?.status, selectedSession?.loading, selectedSession?.failed]);
    if (eligibilitySignature && eligibilitySignature !== eligibility) composerRevision++;
    eligibilitySignature = eligibility;
    renderComposerPicker(choices);
    return choices;
  }
  function rememberComposerPreference() {
    const previous = composerPreferences.get(activeScope) ?? restoreComposerPreference(activeScope);
    const stored = safeComposerPreference({ ...composerPreference, access: composerPreference.access === 'native_full' ? previous.access : composerPreference.access });
    composerPreferences.set(activeScope, stored);
    try { localStorage.setItem(composerKey(activeScope), JSON.stringify(stored)); }
    catch { /* The in-memory preference still applies for this tab. */ }
  }
  function updateComposerPreference(change) {
    if (eventBusy || !activeScope) return;
    composerRevision++;
    composerPreference = { ...composerPreference, ...change };
    if (change.access === 'native_full') nativeContext = nativeSelectionContext(composerSettings());
    const { models, thinking, access } = renderComposer();
    composerPreference = { harness: eventHarness.value, model: models.selected?.value ?? '', thinking: thinking.value, access: access.value };
    rememberComposerPreference();
  }
  function selectEngine(value) {
    if (eventBusy || !activeScope) return;
    resetNativeAccess(); eventHarness.value = value;
    updateComposerPreference({ model: '', thinking: '' }); controls();
  }
  function closeComposerPicker(restoreFocus = false) {
    const trigger = openComposerPicker === 'model' ? modelToggle : accessToggle;
    openComposerPicker = '';
    for (const [button, picker] of [[modelToggle, modelPicker], [accessToggle, accessPicker]]) {
      if (picker) picker.hidden = true;
      button?.setAttribute('aria-expanded', 'false');
    }
    if (restoreFocus && trigger && !trigger.disabled) trigger.focus();
  }
  function toggleComposerPicker(kind) {
    const picker = kind === 'model' ? modelPicker : accessPicker;
    if (!picker || eventBusy || !activeScope) return;
    if (openComposerPicker === kind) { closeComposerPicker(true); return; }
    closeComposerPicker(); renderComposer(); openComposerPicker = kind; picker.hidden = false;
    const trigger = kind === 'model' ? modelToggle : accessToggle;
    trigger?.setAttribute('aria-expanded', 'true');
    const target = kind === 'model' ? modelSearch ?? modelChoices?.querySelector('button') : accessInputs.find(([, input]) => input.checked && !input.disabled)?.[1] ?? accessInputs.find(([, input]) => !input.disabled)?.[1];
    target?.focus();
  }
  function submissionAvailable(choices = composerSettings()) {
    const id = $('runtimeEventSession').value, session = replySession(state, selectedSession, id, activeScope);
    return visible && !document.hidden && !eventBusy && ready() && !id.startsWith('queued:') && session?.status !== 'waiting_approval'
      && !(selectedSession?.id === id && (selectedSession.loading || selectedSession.failed))
      && !(choices.engine.value && choices.engine.harnesses && !choices.engine.available);
  }
  function controls() {
    const replying = $('runtimeEventSession').value, session = replySession(state, selectedSession, replying, activeScope);
    const queued = replying.startsWith('queued:');
    const waiting = session?.status === 'waiting_approval';
    const inspecting = selectedSession?.id === replying && (selectedSession.loading || selectedSession.failed);
    const choices = renderComposer();
    $('runtimeEventSubmit').disabled = eventConfirming || !submissionAvailable(choices);
    $('runtimeEventSubmit').setAttribute('aria-busy', String(eventBusy || eventConfirming));
    $('runtimeEventText').disabled = eventBusy;
    $('runtimeEventSession').disabled = eventBusy || !activeScope;
    eventHarness.disabled = eventBusy;
    $('runtimeTimerSubmit').disabled = timerBusy || !ready();
    const hint = syncFailed ? '状态同步失败，请重新同步后再提交。当前草稿已保留。' : !activeScope ? '先绑定一个设备项目。' : !runtimeStatus(state).ready ? runtimeStatus(state).description : !scope()?.enabled ? '当前范围已停用。可在“绑定设备与项目”中启用。' : inspecting ? selectedSession.failed ? '会话读取失败，请重试或新建对话。' : '正在读取会话…' : waiting ? '先处理此会话的待批准操作，再继续回复。' : queued ? '事件已入队，分配会话后可继续回复；也可选择“新会话”提交独立指令。' : choices.engine.value && choices.engine.harnesses && !choices.engine.available ? '当前 Runner 未安装所选引擎，请重新选择。' : `提交到 ${activeScope}。`;
    $('runtimeEventHint').textContent = `${hint} Enter 发送，Shift + Enter 换行。`;
    $('runtimeScopeSave').disabled = scopeBusy || syncFailed;
    renderMemory();
  }
  function approvalCard(approval, inline = false) {
    const prefix = inline ? 'approval-inline' : 'approval';
    const card = node('article', '', 'runtime-approval-card'); card.dataset.approvalId = approval.id; card.dataset.runtimeKey = `${prefix}-card:${approval.id}`; card.tabIndex = -1;
    const details = approvalDetails(approval);
    const caption = approval.decision === 'approved' ? '已批准' : approval.decision === 'rejected' ? '已拒绝' : ({ pending: '需确认', expired: '已过期', resolved: '已处理', executing: '执行中', executed: '已执行' })[approval.state] ?? '操作确认';
    const heading = node('div', '', 'runtime-card-heading'); heading.append(node('h4', details.toolName), node('span', caption, `runtime-pill${approval.state === 'pending' ? ' is-warning' : ''}`));
    card.append(heading, node('p', `${approval.scopeKey} · ${context(approval.scopeKey)}`, 'runtime-meta'), node('p', details.riskReason || '请核对本次操作的风险与准确参数。', 'runtime-risk'));
    if (!inline) card.append(action(`查看会话 · ${approval.sessionId}`, () => void openSession(approval.sessionId, true, approval.scopeKey), `approval-session:${approval.id}`));
    const parts = approvalPreview(approval);
    for (const part of parts) card.append(node('p', part.label, 'runtime-meta'), previewNode(part));
    if (!parts.some(part => part.format === 'diff' || part.label === 'Diff 预览')) card.append(node('p', '本次请求未提供 Diff 预览，请核对准确参数与工作树。', 'runtime-meta'));
    const args = node('details'), summary = node('summary', '准确工具参数'); args.append(summary, previewNode({ text: jsonText(details.toolArgs) })); card.append(args);
    const expiry = node('p', '', 'runtime-expiry'); expiry.dataset.approvalExpiry = approval.id;
    expiry.title = `到期时间：${timestamp(approval.expiresAt)}`;
    const error = node('p', approvalErrors.get(approval.id) ?? '', 'runtime-error'); error.dataset.approvalError = approval.id; error.setAttribute('role', 'alert');
    const actions = node('div', '', 'runtime-actions');
    for (const [decision, label] of [['approved', '批准这次操作'], ['rejected', '拒绝']]) {
      const button = action(label, () => void resolveApproval(approval.id, decision), `${prefix}:${approval.id}:${decision}`, decision === 'rejected');
      button.dataset.approvalDecision = approval.id; actions.append(button);
    }
    card.append(expiry, error, actions); return card;
  }
  function renderApprovals() {
    const approvals = state.approvals.filter(item => item.scopeKey === activeScope && ['pending', 'expired'].includes(item.state));
    changed('approvals', [activeScope, approvals, [...resolving], [...decisions], [...approvalErrors]], () => {
      const target = $('runtimeApprovals'); target.replaceChildren();
      if (!approvals.length) return empty(target, activeScope ? '当前范围没有待批准操作。' : '绑定范围后，此处显示需要你决定的操作。');
      for (const approval of approvals) target.append(approvalCard(approval));
    });
    tickApprovals();
  }
  function tickApprovals() {
    if (!state) return;
    for (const card of root.querySelectorAll('[data-approval-id]')) {
      const approval = state.approvals.find(item => item.id === card.dataset.approvalId); if (!approval) continue;
      const availability = approvalAvailability(approval, now(), resolving.has(approval.id) || decisions.has(approval.id));
      const expiry = card.querySelector('[data-approval-expiry]');
      expiry.textContent = decisions.has(approval.id) ? `已${decisions.get(approval.id) === 'approved' ? '批准' : '拒绝'}，等待同步记录` : `TTL · ${availability.label} · 到期 ${timestamp(approval.expiresAt)}`;
      card.querySelector('[data-approval-error]').textContent = approvalErrors.get(approval.id) ?? '';
      for (const button of card.querySelectorAll('[data-approval-decision]')) { button.disabled = syncFailed || !availability.canResolve; button.setAttribute('aria-busy', String(resolving.has(approval.id))); }
      card.classList.toggle('is-expired', approval.state === 'expired' || approval.state === 'pending' && !availability.remainingMs);
    }
    const count = state.approvals.filter(approval => approval.scopeKey === activeScope && approvalAvailability(approval, now()).remainingMs > 0 && !decisions.has(approval.id)).length;
    $('runtimeApprovalCount').textContent = String(count);
  }
  async function resolveApproval(id, decision) {
    const approval = state.approvals.find(item => item.id === id);
    if (syncFailed || !approval || decisions.has(id) || !approvalAvailability(approval, now(), resolving.has(id)).canResolve) return;
    resolving.add(id); approvalErrors.delete(id); renderApprovals(); renderThread();
    try {
      await api(`/api/runtime/approvals/${encodeURIComponent(id)}/resolve`, { decision });
      stateRevision++;
      decisions.set(id, decision);
      notify(decision === 'approved' ? '已批准本次操作。' : '已拒绝本次操作。');
      void refresh(true).catch(() => {});
    } catch (error) {
      approvalErrors.set(id, runtimeErrorMessage(error));
      if (['approval_expired', 'approval_consumed'].includes(error.code)) void refresh(true).catch(() => {});
    }
    finally { resolving.delete(id); renderApprovals(); renderThread(); }
  }
  function currentSession() {
    if (!selectedSession) return;
    const latest = replySession(state, selectedSession, selectedSession.id, activeScope) ?? selectedSession;
    // Replace pointer metadata atomically (an engine handoff must not inherit its old native ID).
    return { ...latest, messages: selectedSession.messages, loading: selectedSession.loading, failed: selectedSession.failed, readError: selectedSession.readError };
  }
  function renderSessions() {
    for (const [key, draft] of optimisticEvents) {
      if (state.events.some(event => event.scopeKey === draft.scopeKey && (event.id === draft.eventId || event.dedupeKey === draft.dedupeKey))) optimisticEvents.delete(key);
    }
    if (queuedEvent) {
      const event = state.events.find(item => item.id === queuedEvent.eventId && item.scopeKey === activeScope);
      if (event?.sessionId) { queuedEvent = undefined; chooseSession(event.sessionId); void openSession(event.sessionId, false); }
      else if (event && ['done', 'failed', 'cancelled'].includes(event.status)) {
        $('runtimeEventSession').value = ''; queuedEvent = undefined;
        status('runtimeEventStatus', `事件 ${event.id} · ${labels[event.status]}${event.error ? `：${event.error}` : ''}`, event.status === 'failed');
      }
    }
    const sessions = state.sessions.map(item => ({ ...item, scopeLabel: context(item.scopeKey) }));
    const groups = agentSessionGroups(sessions, state.events, $('agentSearch').value, now());
    const count = groups.reduce((total, group) => total + group.sessions.length, 0);
    $('agentRailStatus').textContent = syncFailed ? '同步中断 · 显示上次记录' : `${state.sessions.length} 个会话${$('agentSearch').value.trim() ? ` · 找到 ${count} 个` : ''}`;
    changed('agent-sessions', [groups, selectedSession?.id, activeScope], () => {
      const target = $('agentSessions'); target.replaceChildren();
      if (!groups.length) return empty(target, $('agentSearch').value.trim() ? '没有找到匹配的会话。' : '还没有会话，从一句话开始。');
      for (const group of groups) {
        const section = node('section', '', 'agent-session-group'); section.append(node('h3', group.label, 'agent-session-group-title'));
        for (const session of group.sessions) {
          const button = action('', () => void openSession(session.id, true, session.scopeKey), `agent-session:${session.id}`);
          button.className = 'agent-session-button'; button.dataset.agentSession = session.id; button.dataset.scopeKey = session.scopeKey;
          button.setAttribute('aria-current', String(selectedSession?.id === session.id && activeScope === session.scopeKey));
          button.append(node('span', agentSessionTitle(session, state.events), 'agent-session-title'), node('span', `${session.scopeLabel} · ${labels[session.status] ?? session.status}`, 'agent-session-meta'));
          if (session.status === 'waiting_approval') button.append(node('span', '待批准', 'runtime-pill is-warning'));
          section.append(button);
        }
        target.append(section);
      }
    });
    changed('session-options', [activeScope, queuedEvent, selectedSession?.id, state.sessions.filter(item => item.scopeKey === activeScope).map(item => [item.id, item.status, item.harness, item.model])], () => {
      const selected = $('runtimeEventSession').value, choices = state.sessions.filter(item => item.scopeKey === activeScope).map(item => [item.id, `${item.id} · ${harnessLabel(item.harness)}${textValue(item.model) ? ` · ${textValue(item.model)}` : ''} · ${labels[item.status] ?? item.status}`]);
      if (queuedEvent) choices.push([`queued:${queuedEvent.eventId}`, `事件 ${queuedEvent.eventId} · 等待分配会话`]);
      // The state snapshot is bounded; never silently change an explicitly selected reply target.
      if (selected && !choices.some(([id]) => id === selected)) choices.push([selected, `${selected} · 已选会话`]);
      options($('runtimeEventSession'), choices, '新会话', selected);
    });
  }
  function fillSuggestion(value) { if (!eventBusy) { $('runtimeEventText').value = value; $('runtimeEventText').focus(); } }
  function threadHero() {
    const hero = node('div', '', 'agent-hero');
    hero.append(node('h2', '要在 HomeAgent 中构建什么？'), node('p', '提交一句话，Runner 在绑定项目里用本地 CLI 执行；需要你确认的操作会直接出现在对话里。'));
    const suggestions = node('div', '', 'agent-suggestions'); suggestions.id = 'agentSuggestions';
    for (const [caption, text] of [['检查测试结果', '检查测试结果，只在失败时告诉我。'], ['总结项目结构', '阅读项目结构，总结架构与入口文件。'], ['查看未提交改动', '查看当前 git 状态，说明未提交的改动。']]) {
      const button = action(caption, () => fillSuggestion(text)); button.dataset.agentSuggestion = text; suggestions.append(button);
    }
    hero.append(suggestions); return hero;
  }
  function turnNode(turn) {
    if (turn.role === 'approval') {
      const wrapper = node('article', '', 'agent-turn is-approval'); wrapper.dataset.turnId = turn.id; wrapper.append(approvalCard(turn.approval, true)); return wrapper;
    }
    const card = node('article', '', `agent-turn is-${turn.role}`); card.dataset.turnId = turn.id;
    const heading = node('div', '', 'agent-turn-meta'); heading.append(node('strong', ({ user: '你', assistant: 'Agent', tool: '工具结果', error: '执行失败' })[turn.role] ?? '消息'));
    if (turn.statusLabel || turn.status) heading.append(node('span', turn.statusLabel || labels[turn.status] || turn.status, `runtime-pill${turn.status === 'failed' ? ' is-error' : ''}`));
    if (turn.pending || turn.status === 'pending') {
      const settings = [turn.harness ? harnessLabel(turn.harness) : '默认引擎', turn.model || 'CLI 默认', `思考：${thinkingLabel(turn.thinking) || '默认'}`, accessLabel(turn.access) || accessLabel('worktree')];
      heading.append(node('span', settings.join(' · ')));
    } else {
      if (turn.harness) heading.append(node('span', harnessLabel(turn.harness)));
      if (turn.role === 'user' && accessLabel(turn.access)) heading.append(node('span', accessLabel(turn.access)));
    }
    card.append(heading);
    if (turn.role === 'tool') {
      const body = node('div', '', 'agent-turn-text'), details = node('details'); details.append(node('summary', '查看工具结果'), node('pre', turn.text, 'runtime-preview')); body.append(details); card.append(body);
    } else card.append(node('div', turn.text, 'agent-turn-text'));
    for (const call of turn.toolCalls ?? []) {
      const details = node('details'); details.append(node('summary', `工具调用 · ${call.name}`), previewNode({ text: jsonText(call.args) })); card.append(details);
    }
    if (turn.toolCallId) card.append(node('small', `调用 ID · ${turn.toolCallId}`, 'runtime-meta'));
    if (turn.diffStat) { const details = node('details'); details.append(node('summary', '变更统计'), previewNode({ text: turn.diffStat })); card.append(details); }
    return card;
  }
  function renderThread(force = false) {
    const session = currentSession();
    $('agentTitle').textContent = session ? agentSessionTitle(session, state?.events) : '新对话';
    $('agentSubtitle').textContent = session ? `${context(activeScope)} · ${harnessLabel(session.harness)}${textValue(session.model) ? ` · ${session.model}` : ''} · ${labels[session.status] ?? '状态未上报'} · 更新 ${timestamp(session.updatedAt)}` : activeScope ? `${context(activeScope)} · 交办一句话，开始新对话。` : '选择设备与项目，然后交办一句话。';
    // Polls may update the head and inspector while typing, but never replace the transcript.
    if (!force && document.activeElement === $('runtimeEventText')) return;
    const turns = agentThreadTurns({ session, events: state?.events, outbox: state?.outbox, approvals: state?.approvals, scopeKey: activeScope, optimistic: [...optimisticEvents.values()] });
    changed('agent-thread', [activeScope, session, turns, [...resolving], [...decisions], [...approvalErrors], syncFailed], () => {
      const target = $('agentThread'), previousScroll = target.scrollTop, nearBottom = target.scrollHeight - previousScroll - target.clientHeight < 100;
      const selected = target.dataset.agentSession !== (session?.id ?? '');
      target.dataset.agentSession = session?.id ?? ''; target.setAttribute('aria-busy', String(!!session?.loading)); target.replaceChildren();
      if (session) {
        target.append(sessionDetails(session));
        if (session.loading) target.append(node('p', '正在读取会话…', 'runtime-meta'));
        if (session.failed) { const error = node('p', session.readError, 'runtime-error'); error.setAttribute('role', 'alert'); target.append(error, action('重新读取会话', () => void openSession(session.id, false), `agent-session-retry:${session.id}`)); }
      }
      if (!session) target.append(threadHero());
      else if (!turns.length && !session.loading && !session.failed) emptyThread(target);
      for (const turn of turns) target.append(turnNode(turn));
      target.scrollTop = selected || nearBottom ? target.scrollHeight : previousScroll;
    });
    tickApprovals();
  }
  function emptyThread(target) { target.append(node('p', '尚无可显示的对话记录；可在下方继续交办。', 'runtime-empty')); }
  async function openSession(id, focus = true, scopeKey = activeScope) {
    if (scopeKey !== activeScope) selectScope(scopeKey);
    queuedEvent = undefined; chooseSession(id);
    if (selectedSession?.id === id && !selectedSession.failed) { if (state) render(); if (focus) $('agentThread').focus({ preventScroll: true }); return; }
    const request = ++sessionRequest, readRevision = ++readSequence, current = state?.sessions.find(item => item.id === id && item.scopeKey === scopeKey);
    selectedSession = { ...current, id, scopeKey, readRevision, loading: true };
    if (state) render(); renderThread(focus);
    if (focus) $('agentThread').focus({ preventScroll: true });
    try {
      const response = sessionPointer(await api(`/api/runtime/sessions/${encodeURIComponent(id)}`));
      if (request !== sessionRequest || scopeKey !== activeScope) return;
      if (response.id !== id || response.scopeKey !== scopeKey) throw new Error('会话指针与当前绑定范围不匹配。');
      const inspected = { ...response, readRevision }, latest = replySession(state, inspected, id, scopeKey);
      selectedSession = { ...latest, messages: response.messages, readRevision: latest === inspected ? readRevision : state.readRevision, loading: false };
    } catch (error) {
      if (request === sessionRequest) selectedSession = { ...selectedSession, loading: false, failed: true, readError: runtimeErrorMessage(error) };
    } finally { if (request === sessionRequest) { renderThread(); controls(); } }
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
    editor.disabled = !activeScope || !draft.loaded || draft.loading || draft.saving;
    editor.readOnly = archive;
    $('runtimeMemoryDirty').hidden = !dirty;
    const stats = memoryStats(draft.content); $('runtimeMemoryStats').textContent = `${stats.lines} 行 · ${stats.bytes} B${path === 'MEMORY.md' ? ' · 上限 200 行 / 25 KiB' : ''}`;
    status('runtimeMemoryStatus', !activeScope ? '选择绑定范围后查看记忆。' : draft.message, draft.error);
    $('runtimeMemorySave').disabled = syncFailed || !activeScope || !draft.loaded || !dirty || draft.loading || draft.saving || archive;
    $('runtimeMemoryReload').disabled = !activeScope || draft.loading || draft.saving;
    $('runtimeMemoryPath').disabled = !activeScope; $('runtimeMemoryOpen').querySelector('button').disabled = !activeScope;
    $('runtimeMemoryNew').disabled = !activeScope;
    $('runtimeMemoryFiles').disabled = !activeScope;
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
    }
    finally { draft.loading = false; renderMemory(); }
  }
  async function saveMemory() {
    const scopeKey = activeScope, path = currentMemoryPath(), draft = draftFor(scopeKey, path), content = draft.content;
    if (syncFailed || !scopeKey || !draft.loaded || draft.loading || draft.saving || content === draft.baseline) return;
    try { validateMemory(content, path, state?.limits); }
    catch (error) { draft.message = error.message; draft.error = true; renderMemory(); return; }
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
      if (!timers.length) return empty(target, activeScope ? '当前范围没有定时器。等待期间不会请求模型。' : '选择绑定范围后管理定时器。');
      for (const timer of timers) {
        const card = node('article', '', 'runtime-timer-card'); card.dataset.runtimeKey = `timer-card:${timer.id}`; card.tabIndex = -1;
        const heading = node('div', '', 'runtime-card-heading'); heading.append(node('h4', ({ follow_up: '后续唤醒', dreaming: '夜间整理', schedule: '定时计划' })[timer.kind] ?? timer.kind), node('span', timer.enabled ? '已启用' : '已暂停', 'runtime-pill'));
        card.append(heading, node('p', timer.prompt, 'runtime-event-text'));
        card.append(node('p', `${timer.cronExpr ? `Cron ${timer.cronExpr}` : timer.intervalSec ? `每 ${timer.intervalSec} 秒` : '一次执行'} · ${timer.enabled ? '下次' : '计划时间（已暂停）'} ${timestamp(timer.nextRunAt)}`, 'runtime-meta'));
        if (timer.precheck) card.append(node('pre', `变化探测：${jsonText(timer.precheck)}`, 'runtime-preview'));
        if (timer.precheck) card.append(node('p', `上次探测指纹 · ${timer.lastHash || '尚未探测'}`, 'runtime-meta'));
        if (timer.followupDepth) card.append(node('p', `连续后续唤醒 · ${timer.followupDepth} 次`, 'runtime-meta'));
        if (timer.sessionId) card.append(action('查看关联会话', () => void openSession(timer.sessionId), `timer-session:${timer.id}`));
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
    const items = state.outbox.filter(item => item.scopeKey === activeScope).sort((a, b) => b.createdAt - a.createdAt);
    changed('outbox', [activeScope, items], () => {
      const target = $('runtimeOutbox'); target.replaceChildren();
      if (!items.length) return empty(target, '尚无通知回执。例行成功检查保持安静。');
      for (const item of items.slice(0, 8)) {
        const card = node('article', '', 'runtime-outbox-card'), payload = item.payload ?? {};
        card.append(node('p', `${item.channel} · ${labels[item.status] ?? item.status}`, 'runtime-meta'), node('p', payload.text ?? payload.message ?? payload.title ?? jsonText(payload), 'runtime-event-text'));
        card.append(node('p', `创建 ${timestamp(item.createdAt)}${item.status === 'sent' ? ` · 回执 ${timestamp(item.sentAt)}` : ['queued', 'sending'].includes(item.status) ? ` · 下次尝试 ${timestamp(item.nextAttemptAt)}` : ''}`, 'runtime-meta'));
        if (item.error) card.append(node('p', `${item.error} · 重试 ${item.retryCount} 次`, 'runtime-error'));
        target.append(card);
      }
    });
  }
  function render() {
    if (!state) { controls(); return; }
    composerPolicy.models = state.models ?? [];
    composerPolicy.scopeEngines = state.scopeEngines ?? [];
    composerPolicy.scopeAccess = Object.fromEntries((state.scopeAccess ?? []).filter(item => typeof item?.scopeKey === 'string' && Array.isArray(item.access)).map(item => [item.scopeKey, item.access]));
    const configuration = syncFailed ? { tone: 'warning', label: '等待重新同步', description: '无法确认当前运行时状态。请重新同步后继续，未保存的草稿已保留。' } : runtimeStatus(state);
    const running = configuration.ready && state.activeScopes?.includes(activeScope);
    $('runtimeStatus').textContent = running ? '运行中' : configuration.label; $('runtimeStatus').className = `runtime-pill is-${running ? 'pending' : configuration.tone}`;
    $('runtimeStatus').title = configuration.description;
    $('runtimeSynced').textContent = `已同步 ${timestamp(lastSync)} · 此视图可见时每 5 秒刷新`;
    renderScopes(); renderApprovals(); renderSessions(); renderThread(); renderTimers(); renderOutbox(); controls();
    changed('limits', state.limits, () => {
      $('runtimeLimits').replaceChildren();
      for (const [key, caption, unit] of [['maxTurnsPerRun', '每次运行轮数', ''], ['maxFollowupsChain', '连续后续唤醒', ' 次'], ['maxRunsPerHour', '每范围每小时启动', ' 次'], ['hourlyScopeTokenCap', '每范围每小时', ' token'], ['runTimeoutMs', '单次超时', ' ms'], ['deferredApprovalTtlMs', '默认批准有效期', ' ms']]) if (state.limits[key] !== undefined) $('runtimeLimits').append(node('dt', caption), node('dd', `${state.limits[key]}${unit}`));
    });
  }
  function schedule() {
    clearTimeout(pollTimer);
    if (visible && !document.hidden && initialized) pollTimer = setTimeout(() => void refresh().catch(() => {}), 5000);
  }
  async function refresh(fresh = false) {
    if (!visible || document.hidden || !initialized) return;
    // A mutation must observe a request made after it committed, even when a poll was already in flight.
    if (fresh && inFlight) { await inFlight.catch(() => {}); return refresh(); }
    if (!inFlight) inFlight = (async () => {
      const revision = stateRevision, readRevision = ++readSequence;
      $('runtimeRetry').disabled = true;
      try {
        const next = await api('/api/runtime/state');
        if (!next || !['scopes', 'events', 'sessions', 'approvals', 'timers', 'outbox'].every(key => Array.isArray(next[key]))
          || ['models', 'scopeAccess', 'scopeEngines'].some(key => next[key] !== undefined && !Array.isArray(next[key])) || !next.limits) throw new Error('运行时响应无效，请检查 Server 版本。');
        if (revision !== stateRevision) return;
        // Snapshots are bounded. Look up this exact receipt even after newer
        // events in the same project have pushed it out of both list windows.
        const queued = queuedEvent;
        if (queued && !next.events.some(event => event.id === queued.eventId && event.scopeKey === queued.scopeKey)) {
          const response = await api(`/api/runtime/events/${encodeURIComponent(queued.eventId)}?${new URLSearchParams({ scopeKey: queued.scopeKey })}`);
          const receipt = eventReceipt(response?.event, queued.scopeKey);
          if (receipt.eventId !== queued.eventId) throw new Error('事件回执与当前排队指令不匹配。');
          next.events = [...next.events, response.event];
          if (revision !== stateRevision) return;
        }
        state = { ...next, readRevision }; syncFailed = false;
        lastSync = Date.now(); serverOffset = typeof next.serverTime === 'number' && Number.isFinite(next.serverTime) ? next.serverTime - lastSync : 0;
        if (selectAfterRefresh && selectAfterRefresh.revision !== scopeRevision) selectAfterRefresh = undefined;
        const desiredScopeExists = state.scopes.some(item => item.scopeKey === selectAfterRefresh?.scopeKey);
        selectScope(desiredScopeExists ? selectAfterRefresh.scopeKey : state.scopes.some(item => item.scopeKey === activeScope) ? activeScope : state.scopes.find(item => item.enabled)?.scopeKey ?? state.scopes[0]?.scopeKey ?? '');
        if (desiredScopeExists) selectAfterRefresh = undefined;
        for (const id of decisions.keys()) if (!state.approvals.some(item => item.id === id && item.state === 'pending' && item.decision == null)) decisions.delete(id);
        $('runtimeError').hidden = true; $('runtimeRetry').hidden = true; render();
      } catch (error) {
        syncFailed = true; $('runtimeRetry').hidden = false;
        $('runtimeError').hidden = false; $('runtimeError').textContent = `${runtimeErrorMessage(error)}${lastSync ? ' 当前显示上次同步的记录。' : ''}`;
        if (!state) { $('runtimeStatus').textContent = '运行时未同步'; $('agentRailStatus').textContent = '同步失败，请重试'; $('agentSubtitle').textContent = '无法读取运行时状态，请检查 Server 连接后重试。'; controls(); }
        else render();
        throw error;
      }
    })().finally(() => { inFlight = undefined; $('runtimeRetry').disabled = false; schedule(); });
    return inFlight;
  }
  function setVisible(next) {
    const active = next && !document.hidden;
    if (active !== viewActive) { visibilityRevision++; composerRevision++; }
    viewActive = active;
    if (!active) { resetNativeAccess(); closeComposerPicker(); }
    visible = next; clearTimeout(pollTimer); clearInterval(clockTimer);
    if (state) controls();
    if (visible && !document.hidden) { clockTimer = setInterval(tickApprovals, 1000); void refresh().catch(() => {}); }
  }
  function update(snapshot) {
    devices = snapshot.devices ?? [];
    if (!scopeBusy) changed('binding-choices', devices.map(item => [item.id, item.name, item.online, item.assistSessionId, item.projects]), () => renderBindingChoices());
    if (state) render();
    if (!initialized) { initialized = true; void Promise.resolve(pushControls.refresh()).catch(error => notify(error.message, true)); if (visible) void refresh().catch(() => {}); }
  }

  function newChat(focus = true) {
    resetNativeAccess(); closeComposerPicker(); composerRevision++;
    selectedSession = undefined; queuedEvent = undefined; sessionRequest++;
    $('runtimeEventSession').value = ''; eventIsolated.checked = true; status('runtimeEventStatus');
    if (state) renderSessions(); renderThread(true); controls();
    if (focus) $('runtimeEventText').focus();
  }
  const shell = root.querySelector('.agent-shell'); let inspectorHidden = false;
  function inspector(hidden, persist = false) {
    inspectorHidden = hidden;
    shell?.classList.toggle('is-inspector-hidden', hidden);
    $('agentInspectorToggle').setAttribute('aria-expanded', String(!hidden));
    if (persist) { try { localStorage.setItem('homeagent.agent.inspector', hidden ? 'hidden' : 'visible'); } catch { /* Storage is optional in private sessions. */ } }
  }
  try { inspector(localStorage.getItem('homeagent.agent.inspector') === 'hidden'); } catch { inspector(false); }
  $('agentInspectorToggle').addEventListener('click', () => inspector(!inspectorHidden, true));
  $('agentNewChat').addEventListener('click', () => newChat());
  $('agentSearch').addEventListener('input', () => { if (state) renderSessions(); });
  for (const button of $('agentSuggestions').querySelectorAll('[data-agent-suggestion]')) button.addEventListener('click', () => fillSuggestion(button.dataset.agentSuggestion));
  $('runtimeEventText').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault(); if (!$('runtimeEventSubmit').disabled) eventForm.requestSubmit();
    }
  });
  $('runtimeEventText').addEventListener('blur', () => { void Promise.resolve().then(() => renderThread()); });
  $('runtimeEventText').addEventListener('input', () => { composerRevision++; });
  eventHarness.addEventListener('change', () => selectEngine(eventHarness.value));
  eventModel?.addEventListener('change', () => { if (!eventModel.disabled) updateComposerPreference({ model: eventModel.value }); });
  eventThinking?.addEventListener('change', () => { if (!eventThinking.disabled) updateComposerPreference({ thinking: eventThinking.value }); });
  for (const button of engineChoices?.querySelectorAll('[data-agent-engine]') ?? []) button.addEventListener('click', () => { if (!button.disabled) selectEngine(button.dataset.agentEngine); });
  modelToggle?.addEventListener('click', () => toggleComposerPicker('model'));
  accessToggle?.addEventListener('click', () => toggleComposerPicker('access'));
  for (const button of [modelToggle, accessToggle]) if (button) button.type = 'button';
  modelSearch?.addEventListener('input', () => renderComposerPicker(composerSettings()));
  modelSearch?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) event.preventDefault();
  });
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && openComposerPicker) { event.preventDefault(); closeComposerPicker(true); }
  });
  const outsideComposerPicker = event => {
    if (!openComposerPicker) return;
    const picker = openComposerPicker === 'model' ? modelPicker : accessPicker, trigger = openComposerPicker === 'model' ? modelToggle : accessToggle;
    // A choice may replace itself while handling click; the original event path is still inside.
    const path = event.composedPath?.() ?? [];
    if (!picker?.contains(event.target) && !trigger?.contains(event.target) && !path.includes(picker) && !path.includes(trigger)) closeComposerPicker();
  };
  root.addEventListener('click', outsideComposerPicker);
  document.addEventListener('pointerdown', outsideComposerPicker);
  document.addEventListener('click', outsideComposerPicker);
  document.addEventListener('focusin', outsideComposerPicker);
  for (const [mode, input] of accessInputs) input.addEventListener('change', () => {
    if (input.checked && !input.disabled) updateComposerPreference({ access: mode });
  });
  eventIsolated.addEventListener('change', () => {
    composerRevision++;
    if (!eventIsolated.checked && scope()?.worktreeOnly) {
      eventIsolated.checked = true; status('runtimeEventStatus', '当前范围需要 worktree 隔离。');
    }
  });
  $('runtimeScope').addEventListener('change', () => { selectScope($('runtimeScope').value); render(); });
  $('runtimeRetry').addEventListener('click', () => void refresh(true).catch(() => {}));
  $('runtimeApprovalsTitle').tabIndex = $('runtimeTimersTitle').tabIndex = -1;
  $('runtimeEventSession').addEventListener('change', () => {
    const id = $('runtimeEventSession').value;
    if (id.startsWith('queued:')) return;
    if (id) void openSession(id); else newChat(false);
  });
  $('runtimeManageScopes').addEventListener('click', () => { inspector(false, true); $('runtimeScopeSetup').open = !$('runtimeScopeSetup').open; if ($('runtimeScopeSetup').open) $('runtimeScopeEdit').focus(); });
  $('runtimeScopeSetup').addEventListener('toggle', () => $('runtimeManageScopes').setAttribute('aria-expanded', String($('runtimeScopeSetup').open)));
  $('runtimeScopeEdit').addEventListener('change', async () => {
    const selection = $('runtimeScopeEdit').value;
    if (scopeDirty && !await ask({ title: '放弃未保存的范围设置？', description: '切换后将读取所选范围的设置。', confirmLabel: '放弃修改' })) { $('runtimeScopeEdit').value = field(scopeForm, 'scopeKey').readOnly ? field(scopeForm, 'scopeKey').value : ''; return; }
    editScope(selection);
  });
  scopeForm.addEventListener('input', () => { scopeDirty = true; });
  scopeForm.addEventListener('change', () => { scopeDirty = true; });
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
    finally { scopeBusy = false; busyForm(scopeForm, false); renderBindingChoices(payload.deviceId, payload.projectId); controls(); }
  });
  function submissionSelection(choices = composerSettings()) {
    return JSON.stringify([composerRevision, scopeRevision, sessionRequest, visibilityRevision, activeScope, scope(), context(activeScope),
      $('runtimeEventText').value, $('runtimeEventSession').value, eventHarness.value, eventModel?.value, eventThinking?.value, eventIsolated.checked,
      accessInputs.filter(([, input]) => input.checked).map(([mode, input]) => [mode, input.disabled]), choices.engine, choices.models.selected,
      choices.thinking.value, choices.access.value, choices.access.allowed, nativeContext, submissionAvailable(choices)]);
  }
  eventForm.addEventListener('submit', async event => {
    event.preventDefault();
    const sessionId = $('runtimeEventSession').value, session = replySession(state, selectedSession, sessionId, activeScope);
    if (eventConfirming || !submissionAvailable() || $('runtimeEventSubmit').disabled) return;
    const mode = accessInputs.find(([, input]) => input.checked)?.[0];
    const choices = composerSettings({ ...composerPreference, model: eventModel?.value, thinking: eventThinking?.value, access: mode ?? composerPreference.access });
    const { models, thinking, access } = choices;
    // A stale native radio must never turn into an ordinary request without a fresh choice.
    if (mode === 'native_full' && (access.value !== 'native_full' || !access.allowed.includes('native_full'))) { renderComposer(); status('runtimeEventStatus', access.nativeReason, true); return; }
    let payload;
    try { payload = eventInput({ scopeKey: activeScope, text: $('runtimeEventText').value, sessionId, harness: eventHarness.value || choices.engine.effective, isolatedWorktree: eventIsolated.checked, model: models.selected?.id, thinking: thinking.value, access: accessInputs.length ? access.value : undefined }); }
    catch (error) { status('runtimeEventStatus', error.message, true); return; }
    if (payload.access === 'native_full') {
      const selection = submissionSelection(choices);
      eventConfirming = true; controls(); closeComposerPicker(true);
      let confirmed = false;
      try {
        confirmed = await ask({ title: '确认本次完全访问？', description: `${harnessLabel(payload.harness)} · ${context(payload.scopeKey)}（${payload.scopeKey}）${sessionId ? ` · 会话 ${sessionId}，保持现有工作目录` : ` · 新会话，${payload.isolatedWorktree ? '使用隔离 worktree' : '使用项目目录'}`}。本次使用引擎原生完全访问，没有逐工具审批或沙箱限制；进程可访问系统账户可访问的资源。仅本次发送生效。`, confirmLabel: '确认并发送', danger: true });
      } catch (error) { status('runtimeEventStatus', runtimeErrorMessage(error), true); }
      finally { eventConfirming = false; controls(); }
      if (!confirmed) return;
      if (!submissionAvailable() || selection !== submissionSelection()) {
        if (activeScope === payload.scopeKey) status('runtimeEventStatus', '草稿、选择或运行状态已变化，请核对后重新发送。');
        return;
      }
    }
    const { scopeKey, text } = payload, signature = JSON.stringify(payload), selectionRevision = scopeRevision, conversationRequest = sessionRequest;
    if (eventDraft?.signature !== signature) eventDraft = { signature, dedupeKey: crypto.randomUUID() };
    const draftKey = eventDraft.dedupeKey, optimistic = { ...payload, harness: payload.harness ?? session?.harness, dedupeKey: draftKey, createdAt: optimisticEvents.get(draftKey)?.createdAt ?? now() };
    optimisticEvents.set(draftKey, optimistic);
    eventBusy = true; busyForm(eventForm, true); renderScopes(); controls(); renderThread(true); status('runtimeEventStatus', '正在持久化事件…');
    try {
      const receipt = eventReceipt(await api('/api/runtime/events', { ...payload, dedupeKey: eventDraft.dedupeKey }), scopeKey);
      stateRevision++;
      const message = `${receipt.inserted ? '事件已保存' : '事件已接收，无需重复提交'} · ${receipt.eventId} · ${labels[receipt.status]}`;
      if (payload.access === 'native_full') resetNativeAccess();
      eventDraft = undefined;
      optimisticEvents.set(draftKey, { ...optimistic, eventId: receipt.eventId, sessionId: receipt.sessionId ?? payload.sessionId });
      if (['done', 'failed', 'cancelled'].includes(receipt.status)) optimisticEvents.delete(draftKey);
      if (selectionRevision === scopeRevision && conversationRequest === sessionRequest) {
        if ($('runtimeEventText').value.trim() === text) $('runtimeEventText').value = '';
        status('runtimeEventStatus', message, receipt.status === 'failed');
        if (receipt.sessionId) { chooseSession(receipt.sessionId); void openSession(receipt.sessionId, false); }
        else if (['pending', 'running'].includes(receipt.status)) { queuedEvent = receipt; chooseSession(`queued:${receipt.eventId}`, `事件 ${receipt.eventId} · 等待分配会话`); }
      } else notify(`${scopeKey} · ${message}`);
      void refresh(true).catch(() => {});
    } catch (error) {
      // A transport failure may have happened after persistence. Keep its dedupe key for retry,
      // but remove the speculative bubble until a snapshot confirms it.
      optimisticEvents.delete(draftKey);
      if (payload.access === 'native_full' && ['native_full_unavailable', 'native_full_operator_only'].includes(error.code)) { resetNativeAccess(); void refresh(true).catch(() => {}); }
      if (selectionRevision === scopeRevision && conversationRequest === sessionRequest) status('runtimeEventStatus', runtimeErrorMessage(error), true); else notify(`${scopeKey} · ${runtimeErrorMessage(error)}`, true);
    }
    finally { eventBusy = false; busyForm(eventForm, false); if (state) { renderScopes(); renderSessions(); } renderThread(); controls(); }
  });
  function chooseSession(id, caption = id) {
    if ($('runtimeEventSession').value !== id) { resetNativeAccess(); composerRevision++; }
    if (![...$('runtimeEventSession').options].some(option => option.value === id)) { const option = node('option', caption); option.value = id; $('runtimeEventSession').append(option); }
    $('runtimeEventSession').value = id;
  }
  $('runtimeMemoryContent').addEventListener('input', () => { const draft = draftFor(); draft.content = $('runtimeMemoryContent').value; draft.revision++; draft.message = '有未保存的修改。'; draft.error = false; renderMemory(); });
  $('runtimeMemoryOpen').addEventListener('submit', event => { event.preventDefault(); try { memoryPaths.set(activeScope, memoryPath($('runtimeMemoryPath').value)); renderMemory(); } catch (error) { status('runtimeMemoryStatus', error.message, true); } });
  $('runtimeMemoryFiles').addEventListener('change', () => { if (!$('runtimeMemoryFiles').value) return; try { memoryPaths.set(activeScope, memoryPath($('runtimeMemoryFiles').value)); $('runtimeMemoryPath').value = currentMemoryPath(); renderMemory(); } catch (error) { status('runtimeMemoryStatus', error.message, true); } });
  $('runtimeMemorySave').addEventListener('click', () => void saveMemory());
  $('runtimeMemoryNew').addEventListener('click', () => {
    if (!activeScope) return;
    try {
      const path = memoryPath($('runtimeMemoryPath').value), draft = draftFor(activeScope, path);
      validateMemory('', path, state?.limits);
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
    timerBusy = true; busyForm(timerForm, true); renderScopes(); controls(); status('runtimeTimerStatus', '正在创建定时器…');
    try {
      await api('/api/runtime/timers', payload);
      stateRevision++;
      if (selectionRevision === scopeRevision) { timerForm.reset(); status('runtimeTimerStatus', '定时器已创建。'); }
      else notify(`${payload.scopeKey} · 定时器已创建。`);
      void refresh(true).catch(() => {});
    } catch (error) { if (selectionRevision === scopeRevision) status('runtimeTimerStatus', runtimeErrorMessage(error), true); else notify(`${payload.scopeKey} · ${runtimeErrorMessage(error)}`, true); }
    finally { timerBusy = false; busyForm(timerForm, false); scheduleMode(); if (state) renderScopes(); controls(); }
  });
  document.addEventListener('visibilitychange', () => setVisible(visible));
  window.addEventListener('beforeunload', event => { if ([...memoryDrafts.values()].some(draft => draft.content !== draft.baseline)) { event.preventDefault(); event.returnValue = ''; } });
  return { update, setVisible, refresh };
}
