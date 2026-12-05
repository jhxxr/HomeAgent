/** Browser-safe presentation and input validation for the persisted runtime contracts. */
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
export const jsonText = value => JSON.stringify(value ?? {}, null, 2);
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
export const textValue = value => typeof value === 'string' ? value : '';
const validScopeKey = value => value.length <= 125 && /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.:-]{1,120}$/.test(value);
const harnessNames = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export const harnessLabel = value => Object.hasOwn(harnessNames, value) ? harnessNames[value] : textValue(value) || '尚未上报';

export function runtimeErrorMessage(error) {
  const messages = {
    approval_pending: '此会话仍在等待批准，请先处理左侧审批。',
    approval_expired: '审批已过期，请重新发起操作以获取新的预览。',
    approval_consumed: '此审批已处理，正在同步最新记录。',
    scope_disabled: '当前范围已停用，请先在“管理范围”中启用。',
    scope_reconfirmation: '设备目录或权限已变化，请在“管理范围”中核对并重新保存绑定。',
    device_unavailable: '绑定设备当前不可用，请检查设备连接与权限。',
    scope_unavailable: '绑定项目已不再授权，请核对设备项目设置。',
    session_scope_mismatch: '会话不属于当前项目，请重新选择会话。',
    worktree_required: '当前范围要求隔离 worktree，请勾选后提交新会话。',
    precheck_required: '每小时内重复执行的计划需要配置变化探测，或将间隔调至至少 3600 秒。',
    probe_forbidden: '请先在“管理范围”中启用运行程序权限，再配置变化探测。',
    dedupe_conflict: '此提交标识已用于另一条指令，请核对指令后重新提交。',
  };
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : textValue(error?.message) || '请求未完成，请检查连接后重试。';
}

export function runtimeStatus(state) {
  if (!state) return { tone: 'pending', label: '等待同步', description: '正在读取运行时配置与持久化记录。', ready: false };
  if (!state.enabled) return { tone: 'muted', label: '运行时已停用', description: '管理员尚未启用事件运行时。可查看已有记录；启用后才能提交事件。', ready: false };
  if (!state.configured) return { tone: 'warning', label: '等待 Runner 配置', description: '尚未完成 Runner 本地 CLI 执行配置。请检查设备连接、项目绑定和本机 CLI 登录；Server 无需配置模型 API。', ready: false };
  return { tone: 'success', label: '运行时已就绪', description: 'Server 调度事件，Runner 在绑定项目内调用本地 CLI 执行。请确认设备在线且所选引擎已安装并登录；需要确认的操作会在左侧等待批准。', ready: true };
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

/** The Server stores a session pointer; CLI message history is not required. */
export function sessionPointer(response) {
  const session = record(record(response).session ?? response);
  if (!textValue(session.id) || !textValue(session.scopeKey)) throw new Error('会话指针格式无效。');
  return session;
}

export function sessionFacts(session) {
  return [
    { label: '本地引擎', text: harnessLabel(session.harness) },
    ...(textValue(session.model) ? [{ label: '模型', text: textValue(session.model) }] : []),
    { label: 'Runner 会话 ID', text: textValue(session.vendorSessionId) || '尚未上报' },
    { label: '工作树 / 目录', text: textValue(session.worktreePath) || '尚未上报' },
    { label: '分支', text: textValue(session.branchName) || '尚未上报' },
    { label: '累计轮数', text: Number.isSafeInteger(session.turnCount) && session.turnCount >= 0 ? String(session.turnCount) : '尚未上报' },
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

export function eventInput(values) {
  const scopeKey = String(values.scopeKey ?? '').trim(), text = String(values.text ?? '').trim();
  if (!validScopeKey(scopeKey)) throw new Error('请选择已绑定的设备项目范围。');
  if (!text || text.length > 8000 || text.includes('\0')) throw new Error('请填写不超过 8000 字且不含空字符的指令。');
  const harness = String(values.harness ?? '').trim(), sessionId = String(values.sessionId ?? '').trim();
  if (harness && !['claude', 'codex', 'pi'].includes(harness)) throw new Error('请选择 Claude Code、Codex、Pi 或默认引擎。');
  if (sessionId && !uuid(sessionId)) throw new Error('请选择有效的会话 ID。');
  return { scopeKey, text, ...(harness ? { harness } : {}), ...(sessionId ? { sessionId } : { isolatedWorktree: values.isolatedWorktree !== false }) };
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
