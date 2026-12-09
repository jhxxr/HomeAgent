/** Browser-safe presentation and input validation for the persisted runtime contracts. */
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
export const jsonText = value => JSON.stringify(value ?? {}, null, 2);
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
export const textValue = value => typeof value === 'string' ? value : '';
const validScopeKey = value => value.length <= 125 && /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.:-]{1,120}$/.test(value);
const harnessNames = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export const harnessLabel = value => Object.hasOwn(harnessNames, value) ? harnessNames[value] : textValue(value) || '尚未上报';
const modelIdPattern = /^[\w./:@-]{1,128}$/;
const thinkingNames = { off: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };
const accessNames = { readonly: '只读', worktree: '审批模式', full: '项目目录（审批）', native_full: '完全访问' };
export const thinkingLabel = value => typeof value === 'string' && Object.hasOwn(thinkingNames, value) ? thinkingNames[value] : '';
export const accessLabel = value => typeof value === 'string' && Object.hasOwn(accessNames, value) ? accessNames[value] : '';

export function runtimeErrorMessage(error) {
  const messages = {
    approval_pending: '此会话仍在等待批准，请在工作空间或“执行与输出”处理待批准操作。',
    approval_expired: '审批已过期，请重新发起操作以获取新的预览。',
    approval_consumed: '此审批已处理，正在同步最新记录。',
    scope_disabled: '当前项目绑定已停用，请在“设备与项目”的执行设置中启用。',
    scope_reconfirmation: '设备目录或权限已变化，请在“设备与项目”的执行设置中核对并重新保存绑定。',
    device_unavailable: '绑定设备当前不可用，请检查设备连接与权限。',
    scope_unavailable: '绑定项目已不再授权，请核对设备项目设置。',
    scope_forbidden: '当前范围未授权写入或执行，无法使用完全访问。',
    native_full_unavailable: '当前引擎或范围不支持完全访问，请检查 Runner 在线状态、本地启用与项目授权后重新选择。',
    native_full_operator_only: '完全访问仅限浏览器操作员逐次确认后提交。',
    session_scope_mismatch: '会话不属于当前项目，请重新选择会话。',
    worktree_required: '当前范围要求隔离 worktree，请勾选后提交新会话。',
    precheck_required: '每小时内重复执行的计划需要配置变化探测，或将间隔调至至少 3600 秒。',
    probe_forbidden: '请先在“设备与项目”的执行设置中启用运行程序权限，再配置变化探测。',
    dedupe_conflict: '此提交标识已用于另一条指令，请核对指令后重新提交。',
  };
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : textValue(error?.message) || '请求未完成，请检查连接后重试。';
}

export function runtimeStatus(state) {
  if (!state) return { tone: 'pending', label: '等待同步', description: '正在读取运行时配置与持久化记录。', ready: false };
  if (!state.enabled) return { tone: 'muted', label: '运行时已停用', description: '管理员尚未启用事件运行时。可查看已有记录；启用后才能提交事件。', ready: false };
  if (!state.configured) return { tone: 'warning', label: '等待 Runner 配置', description: '尚未完成 Runner 本地 CLI 执行配置。请检查设备连接、项目绑定和本机 CLI 登录；Server 无需配置模型 API。', ready: false };
  return { tone: 'success', label: '运行时已就绪', description: 'Server 调度事件，Runner 在绑定项目内调用本地 CLI 执行。请确认设备在线且所选引擎已安装并登录；需要确认的操作可在工作空间或“执行与输出”中处理。', ready: true };
}

export function approvalAvailability(approval, now = Date.now(), busy = false) {
  if (approval.state !== 'pending' || approval.decision != null) return { canResolve: false, label: approval.state === 'expired' ? '已过期' : '已处理', remainingMs: 0 };
  const remainingMs = typeof approval.expiresAt === 'number' && Number.isFinite(approval.expiresAt) ? approval.expiresAt - now : 0;
  if (remainingMs <= 0) return { canResolve: false, label: '已过期，无法批准', remainingMs: 0 };
  return { canResolve: !busy, label: busy ? '正在提交决定…' : `剩余 ${remainingMs < 60000 ? `${Math.ceil(remainingMs / 1000)} 秒` : `${Math.ceil(remainingMs / 60000)} 分钟`}`, remainingMs };
}

export function approvalDetails(approval) {
  const preview = record(approval?.preview);
  return {
    toolName: textValue(preview.toolName) || textValue(approval?.toolName) || '待批操作',
    toolArgs: record(preview.toolArgs ?? approval?.toolArgs),
    riskReason: textValue(approval?.riskReason) || textValue(preview.riskReason),
    cmdDigest: textValue(preview.cmdDigest) || textValue(approval?.cmdDigest),
    worktreePath: textValue(preview.worktreePath) || textValue(approval?.worktreePath),
    localHarness: textValue(preview.localHarness) || textValue(preview.harness) || textValue(approval?.harness) || (preview.localHarness === true ? 'Runner 本地 CLI' : ''),
  };
}

export function approvalPreview(approval) {
  const details = approvalDetails(approval), args = details.toolArgs, preview = record(approval?.preview), live = record(preview.live), parts = [];
  const executable = textValue(args.executable) || textValue(preview.executable);
  const rawCommand = args.command ?? preview.command;
  const command = Array.isArray(rawCommand) ? rawCommand.map(value => JSON.stringify(value)).join(' ') : textValue(rawCommand);
  if (executable) parts.push({ label: '命令与参数', format: 'text', text: [executable, ...(Array.isArray(args.args) ? args.args : Array.isArray(preview.args) ? preview.args : [])].map(value => JSON.stringify(value)).join(' ') });
  else if (command) parts.push({ label: '命令', format: 'text', text: command });
  const cwd = textValue(args.cwd) || textValue(preview.cwd);
  if (cwd) parts.push({ label: '工作目录', format: 'text', text: cwd });
  const diffPreview = preview.diffPreview ?? approval?.diffPreview;
  const diff = textValue(diffPreview) || textValue(args.diff) || textValue(args.patch) || textValue(preview.diff) || textValue(preview.patch);
  if (diffPreview != null && typeof diffPreview !== 'string') parts.push({ label: 'Diff 预览', format: 'text', text: jsonText(diffPreview) });
  else if (diff) parts.push({ label: 'Diff 预览', format: 'diff', text: diff });
  else if (typeof args.oldText === 'string' && typeof args.newText === 'string') parts.push({ label: '拟替换文本片段', format: 'diff', text: `--- ${args.path ?? 'before'}\n+++ ${args.path ?? 'after'}\n${args.oldText.split('\n').map(line => `-${line}`).join('\n')}\n${args.newText.split('\n').map(line => `+${line}`).join('\n')}` });
  else if (typeof preview.before === 'string' && typeof preview.after === 'string') parts.push({ label: '修改前后预览', format: 'diff', text: `--- before\n+++ after\n${preview.before.split('\n').map(line => `-${line}`).join('\n')}\n${preview.after.split('\n').map(line => `+${line}`).join('\n')}` });
  else if (typeof args.content === 'string') parts.push({ label: args.append ? '拟追加内容' : '拟写入内容', format: 'text', text: args.content });
  if (details.worktreePath) parts.push({ label: '工作树 / 目录', format: 'text', text: details.worktreePath });
  if (details.localHarness) parts.push({ label: '执行引擎', format: 'text', text: harnessLabel(details.localHarness) });
  if (details.cmdDigest) parts.push({ label: '单次命令摘要（SHA-256）', format: 'text', text: details.cmdDigest });
  if (typeof live.diff === 'string' && live.diff) parts.push({ label: '当前工作区 Diff（供核对）', format: 'diff', text: live.diff });
  if (!parts.length || Object.keys(preview).some(key => !['command', 'executable', 'args', 'cwd', 'diff', 'patch', 'before', 'after', 'toolName', 'toolArgs', 'riskReason', 'cmdDigest', 'worktreePath', 'diffPreview', 'localHarness', 'harness', 'eventId', 'live'].includes(key))) parts.push({ label: '操作预览', format: 'text', text: jsonText(preview) });
  return parts;
}

export function diffLines(value) {
  return String(value ?? '').split('\n').map(text => ({
    kind: /^(---|\+\+\+|@@)/.test(text) ? 'header' : text.startsWith('+') ? 'add' : text.startsWith('-') ? 'remove' : 'context', text,
  }));
}

/** Only these two helpers produce HTML; every value from the Server is escaped. */
export function diffHtml(value) {
  return diffLines(value).map(line => `<span class="runtime-diff-line is-${line.kind}">${escapeHtml(line.text)}</span>`).join('\n');
}

export function messageHtml(message) {
  const labels = { user: '用户', assistant: '助手', tool: '工具结果' };
  const role = Object.hasOwn(labels, message?.role) ? message.role : 'unknown';
  const calls = Array.isArray(message?.toolCalls) ? message.toolCalls : [];
  return `<article class="runtime-message is-${role}"><h4>${labels[role] ?? '消息'}</h4><div class="runtime-message-text">${escapeHtml(message?.content)}</div>`
    + calls.map(call => `<details><summary>工具调用 · ${escapeHtml(call.name)}</summary><pre>${escapeHtml(jsonText(call.args))}</pre></details>`).join('')
    + (message?.toolCallId ? `<small>调用 ID · ${escapeHtml(message.toolCallId)}</small>` : '') + '</article>';
}

export function eventText(event) {
  const payload = record(event?.payload);
  return textValue(payload.text) || textValue(payload.prompt) || textValue(payload.message) || jsonText(payload);
}

export function runtimeTimeline(state, scopeKey = '') {
  const events = Array.isArray(state?.events) ? state.events : [], sessions = Array.isArray(state?.sessions) ? state.sessions : [];
  return [...events.map(value => ({ kind: 'event', at: value.createdAt, value })), ...sessions.map(value => ({ kind: 'session', at: value.updatedAt, value }))]
    .filter(item => (!scopeKey || item.value.scopeKey === scopeKey) && Number.isFinite(item.at))
    .sort((a, b) => b.at - a.at || a.value.id.localeCompare(b.value.id));
}

export function runtimeTimelineGroups(state, scopeKey = '') {
  const groups = new Map();
  for (const row of runtimeTimeline(state, scopeKey)) {
    if (!groups.has(row.value.scopeKey)) groups.set(row.value.scopeKey, { scopeKey: row.value.scopeKey, rows: [] });
    groups.get(row.value.scopeKey).rows.push(row);
  }
  return [...groups.values()];
}

const agentTime = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8640000000000000 ? value : 0;
const agentLine = value => Array.from(textValue(value).trim().split(/\r\n|\r|\n/)[0].trim()).slice(0, 60).join('');

/** Titles and search results are plain text; the controller owns DOM creation. */
export function agentSessionTitle(session, events = []) {
  const summary = agentLine(session?.lastSummary);
  if (summary) return summary;
  const first = session?.id ? agentScopeEvents(events, session.scopeKey).find(event => event.sessionId === session.id) : undefined;
  const prompt = first ? agentLine(eventText(first)) : '';
  if (prompt) return prompt;
  if (typeof session?.updatedAt === 'number' && Number.isFinite(session.updatedAt) && Math.abs(session.updatedAt) <= 8640000000000000) {
    return `${harnessLabel(session.harness)} · ${new Date(session.updatedAt).toLocaleDateString('zh-CN')}`;
  }
  return `会话 ${textValue(session?.id).slice(0, 8)}`.trim();
}

/** Stable ties retain the Server's order. Scope labels can be supplied by the controller. */
export function agentSessionGroups(sessions = [], events = [], query = '', now = Date.now()) {
  const midnight = new Date(agentTime(now)); midnight.setHours(0, 0, 0, 0);
  const search = textValue(query).trim().toLocaleLowerCase('zh-CN');
  const groups = ['运行中', '今天', '更早'].map(label => ({ label, sessions: [] }));
  for (const session of [...sessions].sort((a, b) => agentTime(b.updatedAt) - agentTime(a.updatedAt))) {
    if (search && ![agentSessionTitle(session, events), session.id, session.scopeKey, session.scopeLabel, session.lastSummary].map(textValue).join('\n').toLocaleLowerCase('zh-CN').includes(search)) continue;
    const index = ['running', 'waiting_approval'].includes(session.status) ? 0 : agentTime(session.updatedAt) >= midnight.getTime() ? 1 : 2;
    groups[index].sessions.push(session);
  }
  return groups.filter(group => group.sessions.length);
}

/** Select an exact scope, never a similarly named project on another device. */
export function agentScopeEvents(events = [], scopeKey = '') {
  return events.filter(event => !scopeKey || event.scopeKey === scopeKey).slice().sort((a, b) => agentTime(a.createdAt) - agentTime(b.createdAt));
}

function eventTurnSettings(payload, draft = {}) {
  const harness = textValue(draft.harness) || textValue(payload?.harness);
  const model = textValue(draft.model) || textValue(payload?.model);
  const thinking = draft.thinking ?? payload?.thinking, access = draft.access ?? payload?.access;
  return { harness, ...(model ? { model } : {}), ...(thinkingLabel(thinking) ? { thinking } : {}), ...(accessLabel(access) ? { access } : {}) };
}

/**
 * Receipts without a session and local submissions remain visible until claimed/observed.
 * `events` and `optimistic` should already be scoped. Identity, not prompt text, dedupes retries.
 */
export function agentOptimisticTurns(events = [], optimistic = []) {
  const turns = [], seen = new Set();
  for (const event of agentScopeEvents(events)) {
    if (event.sessionId != null || !['pending', 'running'].includes(event.status) || seen.has(event.id)) continue;
    seen.add(event.id);
    turns.push({ id: `event:${event.id}`, role: 'user', text: eventText(event), eventId: event.id, scopeKey: event.scopeKey, createdAt: agentTime(event.createdAt), status: 'pending', pending: true, queued: true, statusLabel: '排队中 · 等待 Runner 接单', ...eventTurnSettings(event.payload) });
  }
  for (const draft of Array.isArray(optimistic) ? optimistic : optimistic ? [optimistic] : []) {
    const keys = [textValue(draft.eventId), textValue(draft.dedupeKey), textValue(draft.id)].filter(Boolean), identity = keys[0];
    if (!identity || keys.some(key => seen.has(key)) || events.some(event => event.scopeKey === draft.scopeKey && (event.id === draft.eventId || event.id === draft.id || draft.dedupeKey && event.dedupeKey === draft.dedupeKey))) continue;
    for (const key of keys) seen.add(key);
    turns.push({ id: `optimistic:${identity}`, role: 'user', text: textValue(draft.text) || eventText(draft), scopeKey: draft.scopeKey, createdAt: agentTime(draft.createdAt), status: 'pending', pending: true, optimistic: true, statusLabel: draft.eventId ? '排队中 · 等待同步' : '正在提交…', ...eventTurnSettings(draft.payload, draft) });
  }
  return turns;
}

/** Reconstruct only persisted facts; never invent an assistant response or a tool execution. */
export function agentThreadTurns({ session, events = [], outbox = [], approvals = [], messages = session?.messages, scopeKey = session?.scopeKey ?? '', optimistic = [] } = {}) {
  const legacy = [], activity = [], pendingApprovals = [], scopedEvents = scopeKey ? agentScopeEvents(events, scopeKey) : [];
  if (session?.id) {
    for (const [index, message] of (Array.isArray(messages) ? messages : []).entries()) {
      if (!['user', 'assistant', 'tool'].includes(message.role)) continue;
      legacy.push({ id: `legacy:${session.id}:${index}`, role: message.role, text: textValue(message.content),
        ...(Array.isArray(message.toolCalls) ? { toolCalls: message.toolCalls.map(call => ({ id: textValue(call.id), name: textValue(call.name), args: record(call.args) })) } : {}),
        ...(textValue(message.toolCallId) ? { toolCallId: message.toolCallId } : {}) });
    }
    for (const event of scopedEvents.filter(item => item.sessionId === session.id)) {
      const createdAt = agentTime(event.createdAt);
      activity.push({ id: `event:${event.id}`, role: 'user', text: eventText(event), eventId: event.id, createdAt, status: textValue(event.status), ...eventTurnSettings(event.payload) });
      const outcomes = outbox.filter(item => item.scopeKey === session.scopeKey && item.dedupeKey === `outcome:${event.id}` && textValue(item.payload?.text).trim()).slice().sort((a, b) => agentTime(a.createdAt) - agentTime(b.createdAt));
      const seen = new Set();
      for (const item of outcomes) {
        const text = item.payload.text;
        if (seen.has(text.trim())) continue;
        seen.add(text.trim());
        activity.push({ id: `outcome:${item.id}`, role: 'assistant', text, eventId: event.id, createdAt: Math.max(createdAt, agentTime(item.createdAt)), diffStat: textValue(item.payload.diffStat), harness: textValue(item.payload.harness) });
      }
      if (event.status === 'failed' && textValue(event.error)) activity.push({ id: `error:${event.id}`, role: 'error', text: event.error, eventId: event.id, createdAt: Math.max(createdAt, agentTime(event.finishedAt)) });
    }
    for (const approval of approvals.filter(item => item.sessionId === session.id && item.scopeKey === session.scopeKey && ['pending', 'expired', 'resolved', 'executing', 'executed'].includes(item.state))) {
      pendingApprovals.push({ id: `approval:${approval.id}`, role: 'approval', approval, createdAt: agentTime(approval.createdAt) });
    }
  }
  // Keep each outcome with its triggering event even if another prompt was queued earlier.
  // Approval cards are the only interleaved items; legacy messages always remain first.
  pendingApprovals.sort((a, b) => a.createdAt - b.createdAt);
  const ordered = [...legacy]; let approvalIndex = 0;
  for (const turn of activity) {
    while (approvalIndex < pendingApprovals.length && pendingApprovals[approvalIndex].createdAt <= turn.createdAt) ordered.push(pendingApprovals[approvalIndex++]);
    ordered.push(turn);
  }
  ordered.push(...pendingApprovals.slice(approvalIndex));
  const turns = [];
  for (const turn of ordered) {
    const previous = turns.at(-1);
    if (turn.role === 'assistant' && turn.text.trim() && previous?.role === 'assistant' && previous.text.trim() === turn.text.trim()) continue;
    turns.push(turn);
  }
  if (!turns.length && textValue(session?.lastSummary).trim()) turns.push({ id: `summary:${session.id}`, role: 'assistant', text: session.lastSummary, diffStat: textValue(session.lastDiffStat), harness: textValue(session.harness) });
  const drafts = (Array.isArray(optimistic) ? optimistic : optimistic ? [optimistic] : []).filter(item => item.scopeKey === scopeKey && (item.sessionId == null || item.sessionId === session?.id));
  return [...turns, ...agentOptimisticTurns(scopedEvents, drafts)];
}

/** The Server stores a session pointer; CLI message history is not required. */
export function sessionPointer(response) {
  const session = record(record(response).session ?? response);
  if (!textValue(session.id) || !textValue(session.scopeKey)) throw new Error('会话指针格式无效。');
  return session;
}

export function sessionFacts(session, events = []) {
  const latest = session.id && session.scopeKey ? agentScopeEvents(events, session.scopeKey).findLast(event => event.sessionId === session.id) : undefined;
  const access = accessLabel(latest?.payload?.access);
  return [
    { label: '本地引擎', text: harnessLabel(session.harness) },
    ...(textValue(session.model) ? [{ label: '模型', text: textValue(session.model) }] : []),
    { label: 'Runner 会话 ID', text: textValue(session.vendorSessionId) || '尚未上报' },
    { label: '工作树 / 目录', text: textValue(session.worktreePath) || '尚未上报' },
    { label: '分支', text: textValue(session.branchName) || '尚未上报' },
    { label: '累计轮数', text: Number.isSafeInteger(session.turnCount) && session.turnCount >= 0 ? String(session.turnCount) : '尚未上报' },
    ...(access ? [{ label: '访问模式', text: access }] : []),
  ];
}

/** An inspected pointer may be newer than the bounded polling snapshot. */
export function replySession(state, inspected, id, scopeKey) {
  return [
    { session: inspected?.id === id && inspected.scopeKey === scopeKey && !inspected.loading && !inspected.failed ? inspected : undefined, revision: inspected?.readRevision ?? 0 },
    { session: state?.sessions?.find(item => item.id === id && item.scopeKey === scopeKey), revision: state?.readRevision ?? 0 },
  ].filter(item => item.session).sort((a, b) => (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0) || b.revision - a.revision)[0]?.session;
}

export function eventReceipt(response, scopeKey) {
  const event = record(record(response).event ?? response);
  if (!uuid(event.id) || event.scopeKey !== scopeKey || !['pending', 'running', 'done', 'failed', 'cancelled'].includes(event.status) || event.sessionId != null && !uuid(event.sessionId)) throw new Error('事件回执无效，请同步运行时间线后核对，避免重复提交。');
  return { eventId: event.id, scopeKey, sessionId: event.sessionId ?? null, status: event.status, inserted: response.inserted !== false };
}

/** Storage never carries a native grant, including values left by another tab or older UI. */
export function safeComposerPreference(value) {
  const saved = record(value);
  return {
    harness: Object.hasOwn(harnessNames, textValue(saved.harness)) ? saved.harness : '',
    model: textValue(saved.model),
    thinking: thinkingLabel(saved.thinking) ? saved.thinking : '',
    access: saved.access === 'readonly' ? 'readonly' : 'worktree',
  };
}

export function filterComposerModels(models = [], query = '') {
  const search = textValue(query).trim().toLocaleLowerCase('zh-CN');
  return models.filter(model => !search || [model.id, model.label, model.provider, harnessLabel(model.harness), `${harnessLabel(model.harness)} · ${model.provider}`].map(textValue).join('\n').toLocaleLowerCase('zh-CN').includes(search));
}

/** Scoped calls never borrow a catalog or native entitlement from another Runner. */
export function composerChoices({ models = [], scopeKey = '', scopeEngines, scopeAccess, harness, sessionId, sessions = [], preference } = {}) {
  const saved = record(preference);
  const scoped = textValue(scopeKey) !== '' || scopeEngines !== undefined;
  const advertised = scoped && Array.isArray(scopeEngines) ? scopeEngines.find(item => item?.scopeKey === scopeKey) : undefined;
  const installed = Array.isArray(advertised?.harnesses) ? Object.keys(harnessNames).filter(kind => advertised.harnesses.includes(kind)) : null;
  const requestedHarness = textValue(harness ?? saved.harness);
  const explicit = Object.hasOwn(harnessNames, requestedHarness) ? requestedHarness : '';
  const session = sessionId ? sessions.find(item => item.id === sessionId && (!scopeKey || item.scopeKey === scopeKey)) : undefined;
  const sessionHarness = textValue(session?.harness);
  const continued = Object.hasOwn(harnessNames, sessionHarness) ? sessionHarness : '';
  const engine = explicit || continued;
  const source = scoped ? advertised?.models : models, seen = new Set();
  const catalog = (Array.isArray(source) ? source : []).filter(model => {
    if (typeof model?.harness !== 'string' || !Object.hasOwn(harnessNames, model.harness) || typeof model.id !== 'string' || !modelIdPattern.test(model.id)
      || installed && !installed.includes(model.harness) || model.harness === 'codex' && model.id !== 'default') return false;
    const key = `${model.harness}|${model.id}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  const visible = catalog.filter(model => model.id !== 'default' && (!engine || model.harness === engine));
  const counts = new Map();
  for (const model of visible) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  const qualified = model => `${model.harness}|${model.id}`;
  const entries = visible.map(model => ({
    id: model.id, harness: model.harness, label: textValue(model.label) || model.id,
    provider: textValue(model.provider) || (model.id.includes('/') ? model.id.split('/')[0] : harnessLabel(model.harness)),
    value: counts.get(model.id) > 1 ? qualified(model) : model.id,
  }));
  const selected = entries.find(model => model.value === saved.model || qualified(model) === saved.model)
    ?? entries.find(model => model.id === saved.model && model.harness === saved.harness) ?? null;
  const defaultHarness = textValue(advertised?.defaultHarness);
  const defaultEngine = Object.hasOwn(harnessNames, defaultHarness) ? defaultHarness : '';
  const turnEngine = explicit || selected?.harness || continued || (!sessionHarness ? defaultEngine : '');
  const available = !!turnEngine && (!installed || installed.includes(turnEngine));
  const model = catalog.find(item => item.harness === turnEngine && item.id === (selected?.id ?? 'default'));
  // Only Pi currently applies selectable thinking. Missing metadata means CLI default.
  const levels = turnEngine === 'pi' && Array.isArray(model?.thinking) ? Object.entries(thinkingNames).filter(([level]) => model.thinking.includes(level)) : [];
  const currentModel = !selected && turnEngine === continued ? textValue(session?.model) : '';
  const defaultLabel = currentModel ? `沿用会话 · ${currentModel}` : session && turnEngine === continued ? '沿用会话模型' : 'CLI 默认';
  const grants = Array.isArray(scopeAccess) ? scopeAccess : ['readonly', 'worktree'];
  const allowed = ['readonly', 'worktree'].filter(mode => grants.includes(mode));
  if (!allowed.length) allowed.push('readonly');
  const native = available && grants.includes('native_full') && Array.isArray(advertised?.nativeFull) && advertised.nativeFull.includes(turnEngine);
  if (native) allowed.push('native_full');
  const requestedAccess = accessLabel(saved.access) ? saved.access : 'worktree';
  const access = allowed.includes(requestedAccess) ? requestedAccess : allowed.includes('worktree') ? 'worktree' : 'readonly';
  const nativeReason = native ? '本次使用引擎原生完全访问，没有逐工具审批或沙箱限制；进程可访问系统账户可访问的资源。工作目录保持当前选择，每次发送都需确认。'
    : textValue(advertised?.nativeFullReason) || (!advertised ? 'Runner 尚未上报完全访问能力。' : !available ? '请先选择当前 Runner 可用的引擎。' : `${harnessLabel(turnEngine)} 当前未获完全访问授权。`);
  const fallbackNotice = access !== requestedAccess ? `当前范围不支持${accessLabel(requestedAccess)}，已切换为${accessLabel(access)}模式。` : '';
  return {
    engine: { value: explicit, effective: turnEngine, harnesses: installed, available },
    models: { options: entries, grouped: !engine, selected, defaultLabel, currentLabel: selected?.label ?? defaultLabel },
    thinking: { options: levels, value: levels.some(([level]) => level === saved.thinking) ? saved.thinking : '', disabled: !levels.length },
    access: { allowed, value: access, nativeReason },
    ...(fallbackNotice ? { fallbackNotice } : {}),
  };
}

export function eventInput(values) {
  const scopeKey = String(values.scopeKey ?? '').trim(), text = String(values.text ?? '').trim();
  if (!validScopeKey(scopeKey)) throw new Error('请选择已绑定的设备项目范围。');
  if (!text || text.length > 8000 || text.includes('\0')) throw new Error('请填写不超过 8000 字且不含空字符的指令。');
  const harness = String(values.harness ?? '').trim(), sessionId = String(values.sessionId ?? '').trim();
  if (harness && !Object.hasOwn(harnessNames, harness)) throw new Error('请选择 Claude Code、Codex、Pi 或默认引擎。');
  if (sessionId && !uuid(sessionId)) throw new Error('请选择有效的会话 ID。');
  const { model = '', thinking = '', access = 'worktree' } = values;
  if (typeof model !== 'string' || model && !modelIdPattern.test(model)) throw new Error('请选择有效的模型 ID。');
  if (thinking !== '' && !thinkingLabel(thinking)) throw new Error('请选择有效的思考等级。');
  if (!accessLabel(access)) throw new Error('请选择有效的访问模式。');
  if (access === 'native_full' && !harness) throw new Error('完全访问需要明确的执行引擎。');
  // Workspace selection is independent of permission. A continuation keeps its cwd;
  // only the legacy project-directory mode retains its v2 isolation override.
  const isolation = access === 'full' ? { isolatedWorktree: false } : sessionId ? {} : { isolatedWorktree: values.isolatedWorktree !== false };
  return {
    scopeKey, text, ...(harness ? { harness } : {}), ...(sessionId ? { sessionId } : {}), ...isolation,
    ...(model && model !== 'default' ? { model } : {}), ...(thinking ? { thinking } : {}), ...(access !== 'worktree' ? { access } : {}),
  };
}

export function memoryPath(value) {
  const path = String(value ?? '').trim();
  const parts = path.split('/');
  if (!path || path.length > 512 || parts.length > 16 || /[\\<>:"|?*\u0000-\u001f\u007f]/.test(path) || parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) || part.toLowerCase().startsWith('.homeagent-tmp-'))) throw new Error('请输入相对记忆路径，例如 MEMORY.md 或 notes/project.md。');
  return path.toLowerCase() === 'memory.md' ? 'MEMORY.md' : path;
}

export function memoryStats(content) {
  const lines = content ? content.split(/\r\n|\r|\n/) : [];
  if (lines.at(-1) === '') lines.pop();
  return { lines: lines.length, bytes: new TextEncoder().encode(content).length };
}
export function validateMemory(content, path, limits = {}) {
  path = memoryPath(path);
  const stats = memoryStats(content);
  if (path.split('/')[0].toLowerCase() === 'archives') throw new Error('会话归档为只读文件。');
  if (content.includes('\0')) throw new Error('记忆内容不能包含空字符。');
  if (path === 'MEMORY.md' && (stats.lines > Math.min(200, limits.memoryIndexLines ?? 200) || stats.bytes > Math.min(25600, limits.memoryIndexBytes ?? 25600))) throw new Error('MEMORY.md 不能超过 200 行或 25 KiB。请将详细记录移入其他记忆文件。');
  if (path !== 'MEMORY.md' && stats.bytes > 256 * 1024) throw new Error('记忆文件不能超过 256 KiB。请拆分为多个文件。');
  return stats;
}

export const shouldApplyMemoryResponse = (request, current) => request.scopeKey === current.scopeKey && request.path === current.path && request.revision === current.revision;

export function scopeInput(values, devices) {
  const scopeKey = String(values.scopeKey ?? '').trim();
  if (!validScopeKey(scopeKey)) throw new Error('范围键使用 <runner_id>:<project_slug>，例如 taishi:homeagent；也兼容已有 proj: 或 dev: 范围。');
  const device = devices.find(item => item.id === values.deviceId && !item.assistSessionId);
  if (!device || !device.projects?.some(project => project.id === values.projectId)) throw new Error('请选择已配置的设备与项目。');
  return { scopeKey, deviceId: device.id, projectId: values.projectId, enabled: values.enabled === true, allowWrites: values.allowWrites === true, allowExecution: values.allowExecution === true, allowGit: values.allowGit === true, worktreeOnly: values.worktreeOnly !== false };
}

function validateCron(value) {
  if (value.length > 100) throw new Error('Cron 不能超过 100 个字符。');
  const fields = value.trim().split(/\s+/), ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  if (fields.length !== 5) throw new Error('Cron 需要 5 个字段：分 时 日 月 星期。');
  fields.forEach((field, index) => {
    const [min, max] = ranges[index];
    for (const part of field.split(',')) {
      const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) throw new Error('Cron 仅支持数字、*、范围、逗号与正整数步长。');
      if (match[1] !== '*') {
        const bounds = match[1].split('-').map(Number);
        if (bounds.some(number => number < min || number > max) || bounds.length === 2 && bounds[0] > bounds[1]) throw new Error('Cron 字段超出允许范围。');
      }
      if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > max - min + 1)) throw new Error('Cron 步长超出允许范围。');
    }
  });
  return fields.join(' ');
}

export function timerInput(values, now = Date.now()) {
  const scopeKey = String(values.scopeKey ?? '').trim(), prompt = String(values.prompt ?? '').trim();
  if (!validScopeKey(scopeKey) || !prompt || prompt.length > 8000 || prompt.includes('\0')) throw new Error('请选择绑定范围并填写不超过 8000 字且不含空字符的定时指令。');
  const output = { scopeKey, prompt };
  if (values.mode === 'interval') {
    const intervalSec = Number(values.intervalSec);
    if (!Number.isSafeInteger(intervalSec) || intervalSec < 60 || intervalSec > 31536000) throw new Error('重复间隔需为 60–31536000 秒的整数。');
    output.intervalSec = intervalSec;
  } else if (values.mode === 'cron') output.cronExpr = validateCron(String(values.cronExpr ?? ''));
  else if (values.mode === 'once') {
    const nextRunAt = new Date(values.nextRunAt).getTime();
    if (!Number.isFinite(nextRunAt) || nextRunAt <= now) throw new Error('请选择将来的执行时间。');
    output.nextRunAt = nextRunAt;
  } else throw new Error('请选择有效的计划类型。');
  const executable = String(values.precheckExecutable ?? '').trim();
  if (executable) {
    if (executable.length > 4096 || /[\u0000-\u001f]/.test(executable)) throw new Error('探测程序路径无效。');
    let args;
    try { args = JSON.parse(String(values.precheckArgs || '[]')); } catch { throw new Error('探测参数需为 JSON 字符串数组。'); }
    if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0'))) throw new Error('探测参数需为 JSON 字符串数组，最多 64 项。');
    const cwd = String(values.precheckCwd ?? '').trim();
    if (cwd.length > 4096 || /[\u0000-\u001f]/.test(cwd)) throw new Error('探测工作目录无效。');
    output.precheck = { executable, args, ...(cwd ? { cwd } : {}), timeoutMs: 10000 };
  } else if (String(values.precheckArgs ?? '').trim() && String(values.precheckArgs).trim() !== '[]' || String(values.precheckCwd ?? '').trim()) throw new Error('请先填写探测程序。');
  return output;
}
