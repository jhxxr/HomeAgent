import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import * as runtimeModel from '../public/runtime-model.js';
import {
  approvalAvailability, approvalDetails, approvalPreview, diffHtml, diffLines,
  escapeHtml, eventInput, eventReceipt, eventText, harnessLabel, memoryPath, memoryStats,
  messageHtml, replySession, runtimeErrorMessage, runtimeStatus, runtimeTimeline, runtimeTimelineGroups, scopeInput,
  sessionFacts, sessionPointer, shouldApplyMemoryResponse, timerInput, validateMemory,
} from '../public/runtime-model.js';
import { dashboard } from '../src/server/dashboard.js';
import { consentFormView } from '../src/server/consent-views.js';
import { runtimeManagementStatusView, projectExecutionView, executionHistoryView, notificationSettingsView } from '../src/server/runtime-management-view.js';
const runtimeView = runtimeManagementStatusView + projectExecutionView + executionHistoryView + notificationSettingsView;
const nativeModelId = 'provider/alpha-v3';

const source = (file: string) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');


test('the dashboard removes Agent and keeps project management, history and notifications in their destination panels', async () => {
  const views = ['overview', 'workspaces', 'devices', 'jobs', 'access', 'activity', 'settings'];
  const nav = [...dashboard.matchAll(/<button\b[^>]*class="console-nav-button(?: is-selected)?"[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0]);
  assert.deepEqual(nav.map(button => /data-console-view="([^"]+)"/.exec(button)![1]), views);
  assert.match(nav[0]!, /is-selected.*data-console-view="overview"/);
  assert.match(nav[1]!, /工作空间/);
  assert.doesNotMatch(dashboard, /data-console-(?:view|panel)="runtime"|id="(?:agentNewChat|runtimeEventForm|runtimeAccessFull)"|\/assets\/runtime\.css/);
  for (const [panel, id] of [['devices', 'runtimeProjectSettings'], ['jobs', 'runtimeExecutionHistory'], ['settings', 'runtimePushControls']]) {
    const start = dashboard.indexOf('id="console-view-' + panel + '"');
    const end = dashboard.indexOf('id="console-view-', start + 1);
    const fragment = dashboard.slice(start, end < 0 ? undefined : end);
    assert.ok(fragment.includes('id="' + id + '"'), id);
  }
  const ids = [...dashboard.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.doesNotMatch(dashboard, /\son[a-z]+\s*=|<script(?![^>]*\bsrc=)|\sstyle\s*=/i);
  const [controller, entry, css] = await Promise.all(['public/runtime-management.js', 'public/dashboard.js', 'public/runtime-management.css'].map(source));
  assert.match(entry, /createRuntimeManagement/);
  assert.match(entry, /consoleView\.showView\('devices'\); runtimeManagement\.openScopes\(\)/);
  assert.match(entry, /'x-csrf-token': csrf/);
  assert.doesNotMatch(controller, /\bfetch\(|\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|api\('\/api\/runtime\/events'/);
  assert.doesNotMatch(entry, /createRuntimeConsole|from '\.\/runtime\.js'/);
  for (const contents of [controller, entry]) for (const match of contents.matchAll(/from '(\.\/[^']+)'/g)) await source('public/' + match[1]!.slice(2));
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
});

test('Workspaces retains the shared console chrome and outer canvas at every screen size', async () => {
  const [css, controller] = await Promise.all(['public/console.css', 'public/console.js'].map(source));
  for (const contents of [css, controller]) assert.doesNotMatch(contents, /console-workspace-nav|consoleManageMenu|consoleWorkspaceHome|consoleWorkspaceLogout/);
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1]!, declarations = rule[2]!;
    if (!/\[data-console-view\s*=\s*['"]workspaces['"]\]/.test(selector)) continue;
    if (/\.console-(?:topbar|kpis|nav|view-heading|footer)\b/.test(selector)) {
      assert.doesNotMatch(declarations, /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\s|;|!|$))/, `shared console controls cannot be hidden on Workspaces: ${selector.trim()}`);
    }
    if (/\bmain\b/.test(selector) || /body\.console-page/.test(selector)) {
      assert.doesNotMatch(declarations, /(?:^|;)\s*(?:(?:max-|min-)?width|padding(?:-[\w-]+)?|margin(?:-[\w-]+)?|background(?:-[\w-]+)?)\s*:/, `Workspaces uses the same outer canvas: ${selector.trim()}`);
    }
  }
});

test('console status and runner text meet WCAG AA (restoring #188568 fails)', async () => {
  const [css, sharedCss] = await Promise.all([source('public/console.css'), source('public/style.css')]);
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = (stylesheet: string, selector: string) => {
    const match = new RegExp(`(?:^|\\n)\\s*${escape(selector)}\\s*\\{([^}]*)\\}`).exec(stylesheet);
    assert.ok(match, `missing CSS rule: ${selector}`);
    return match[1]!;
  };
  const declaration = (body: string, property: string) => {
    const match = new RegExp(`(?:^|;)\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)?${property}\\s*:\\s*([^;]+)`).exec(body);
    assert.ok(match, `missing CSS declaration: ${property}`);
    return match[1]!.trim();
  };

  const tokenBlock = rule(css, 'body.console-page');
  const sharedTokens = rule(sharedCss, ':root');
  const statusRule = rule(css, '.ha-console .system-status');
  const errorRule = rule(css, '.ha-console .system-status.error');
  const countRule = rule(css, '.ha-console .console-node.is-online .console-node-count');
  assert.equal(declaration(statusRule, 'color'), 'var(--console-teal-ink)');
  assert.equal(declaration(countRule, 'color'), 'var(--console-teal-ink)');

  const parseHex = (value: string, label: string) => {
    const match = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value);
    assert.ok(match, `${label} must be a three- or six-digit CSS hex color: ${value}`);
    const digits = match[1]!.length === 3 ? [...match[1]!].map(digit => digit + digit).join('') : match[1]!;
    return [0, 2, 4].map(index => Number.parseInt(digits.slice(index, index + 2), 16));
  };
  const foreground = parseHex(declaration(tokenBlock, '--console-teal-ink'), '--console-teal-ink');
  const errorHex = declaration(errorRule, 'color');
  assert.match(errorHex, /^#[\da-f]{6}$/i, 'error status must use its own literal rose');
  const errorForeground = parseHex(errorHex, 'error status rose');

  // Resolve the body surface's declared color-mix and root tokens from the shipped stylesheets.
  const bodyMix = /^color-mix\(in srgb,\s*var\((--[\w-]+)\)\s*(\d+(?:\.\d+)?)%,\s*var\((--[\w-]+)\)\s*\)$/i.exec(declaration(tokenBlock, 'background'));
  assert.ok(bodyMix, 'body background must remain a resolvable sRGB mix of declared tokens');
  const firstMixColor = parseHex(declaration(sharedTokens, bodyMix[1]!), bodyMix[1]!);
  const secondMixColor = parseHex(declaration(sharedTokens, bodyMix[3]!), bodyMix[3]!);
  const firstWeight = Number(bodyMix[2]!) / 100;
  const bodyBackground = firstMixColor.map((channel, index) => Math.round(channel * firstWeight + secondMixColor[index]! * (1 - firstWeight)));

  const restingCard = rule(css, '.ha-console .console-device-grid .console-node');
  const hoveredCard = rule(css, '.ha-console .console-device-grid .console-node:hover');
  const activeCard = rule(css, '.ha-console .console-device-grid .console-node.is-active');
  const pairs = [
    { state: 'connection label', foreground, background: bodyBackground },
    { state: 'connection label error state', foreground: errorForeground, background: bodyBackground },
    { state: 'online count on resting card', foreground, background: parseHex(declaration(restingCard, 'background'), 'resting card background') },
    { state: 'online count on hovered card', foreground, background: parseHex(declaration(hoveredCard, 'background'), 'hovered card background') },
    { state: 'online count on active card', foreground, background: parseHex(declaration(activeCard, 'background'), 'active card background') },
  ];
  const linear = (channel: number) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (rgb: number[]) => 0.2126 * linear(rgb[0]!) + 0.7152 * linear(rgb[1]!) + 0.0722 * linear(rgb[2]!);
  for (const { state, foreground: text, background } of pairs) {
    const [lighter, darker] = [luminance(text), luminance(background)].sort((a, b) => b - a);
    const ratio = (lighter! + 0.05) / (darker! + 0.05);
    assert.ok(ratio >= 4.5, `${state} contrast is ${ratio.toFixed(3)}:1 (must be at least 4.5:1)`);
  }

  // Keep the shared, brighter green for oversized/non-text uses rather than darkening it for small text.
  assert.equal(declaration(tokenBlock, '--console-teal'), 'var(--green)');
  assert.equal(declaration(sharedTokens, '--green').toLowerCase(), '#188568');
});

test('runtime configuration never presents disabled or unconfigured execution as active', () => {
  assert.equal(runtimeStatus().ready, false);
  const disabled = runtimeStatus({ enabled: false, configured: true });
  assert.equal(disabled.ready, false); assert.match(disabled.label, /停用/);
  const missing = runtimeStatus({ enabled: true, configured: false });
  assert.equal(missing.ready, false); assert.match(missing.label, /Runner/);
  assert.match(missing.description, /本地 CLI/); assert.match(missing.description, /Server 无需配置模型 API/);
  assert.doesNotMatch(missing.description, /设置提供方|所需凭据/);
  assert.equal(runtimeStatus({ enabled: true, configured: true }).ready, true);
  assert.deepEqual(runtimeTimeline({ events: [], sessions: [] }), []);
});

test('approvals expire exactly at their deadline and closed or in-flight decisions cannot be submitted', () => {
  const pending = { state: 'pending', expiresAt: 2000, decision: null };
  assert.equal(approvalAvailability(pending, 1999).canResolve, true);
  assert.equal(approvalAvailability(pending, 2000).canResolve, false);
  assert.match(approvalAvailability(pending, 2001).label, /过期/);
  assert.equal(approvalAvailability(pending, 1, true).canResolve, false);
  for (const state of ['resolved', 'executing', 'executed', 'expired']) assert.equal(approvalAvailability({ ...pending, state }, 1).canResolve, false);
  for (const decision of ['approved', 'rejected']) assert.equal(approvalAvailability({ ...pending, decision }, 1).canResolve, false);
  for (const expiresAt of [undefined, null, NaN, Infinity, '2000']) assert.equal(approvalAvailability({ ...pending, expiresAt }, 1).canResolve, false);
});

test('approval command and Diff previews preserve exact arguments and distinguish the current workspace snapshot', () => {
  const submitted = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+<script>alert(1)</script>';
  const parts = approvalPreview({ toolArgs: { executable: 'C:/Program Files/node.exe', args: ['a b', '"literal"'], cwd: 'src', diff: submitted }, preview: { live: { diff: '--- working tree' } } });
  assert.equal(parts[0].text, '"C:/Program Files/node.exe" "a b" "\\"literal\\""');
  assert.equal(parts.find(part => part.label === '工作目录')?.text, 'src');
  assert.equal(parts.find(part => part.label === 'Diff 预览')?.text, submitted);
  assert.equal(parts.find(part => part.label === '当前工作区 Diff（供核对）')?.text, '--- working tree');
  const edit = approvalPreview({ toolArgs: { path: 'a.txt', oldText: 'before', newText: 'after' }, preview: {} });
  assert.match(edit[0].text, /-before\n\+after/);
  const writing = approvalPreview({ toolArgs: { path: 'a.txt', content: '<unsafe>' }, preview: {} });
  assert.equal(writing[0].label, '拟写入内容'); assert.equal(writing[0].text, '<unsafe>');
});

test('local CLI approval previews read exact tool, worktree, digest and diff fields from the persisted preview', () => {
  const preview = {
    toolName: 'item/commandExecution/requestApproval',
    toolArgs: { command: 'git push origin HEAD', cwd: 'E:/repo' },
    cmdDigest: 'a'.repeat(64), worktreePath: 'E:/repo/.worktrees/run',
    diffPreview: '--- a/file\n+++ b/file\n+<img onerror=alert(1)>', localHarness: 'codex',
  };
  const approval = { toolName: 'legacy_gate', toolArgs: { command: 'stale' }, riskReason: 'Push publishes code', preview };
  assert.deepEqual(approvalDetails(approval), {
    toolName: preview.toolName, toolArgs: preview.toolArgs, riskReason: approval.riskReason,
    cmdDigest: preview.cmdDigest, worktreePath: preview.worktreePath, localHarness: 'codex',
  });
  const parts = approvalPreview(approval);
  assert.equal(parts.find(part => part.label === '命令')?.text, 'git push origin HEAD');
  assert.equal(parts.find(part => part.label === '工作树 / 目录')?.text, preview.worktreePath);
  assert.equal(parts.find(part => part.label === '单次命令摘要（SHA-256）')?.text, preview.cmdDigest);
  assert.equal(parts.find(part => part.label === '执行引擎')?.text, 'Codex');
  assert.equal(parts.find(part => part.format === 'diff')?.text, preview.diffPreview);
  assert.equal(approvalPreview({ preview: { diff: 'legacy diff' } }).find(part => part.format === 'diff')?.text, 'legacy diff');
  assert.equal(approvalPreview({ preview: { diffPreview: 'new diff', diff: 'legacy diff' } }).find(part => part.format === 'diff')?.text, 'new diff');
  assert.equal(approvalDetails({ preview: { localHarness: true } }).localHarness, 'Runner 本地 CLI');
  assert.equal(approvalDetails({ preview: { localHarness: true, harness: 'claude' } }).localHarness, 'claude');
  assert.equal(approvalPreview({ toolArgs: { command: ['git', 'push', 'argument with spaces'] }, preview: { command: 'stale command' } })[0]?.text, '"git" "push" "argument with spaces"');
  assert.equal(approvalPreview({ preview: { diffPreview: { patch: '<script>literal</script>' } } })[0]?.text, '{\n  "patch": "<script>literal</script>"\n}');
});

test('display escaping and Diff highlighting cannot turn persisted text into executable markup', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
  const html = diffHtml('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-<img src=x onerror=alert(1)>\n+<script>bad()</script>\n context & data');
  assert.match(html, /is-header/); assert.match(html, /is-add/); assert.match(html, /is-remove/); assert.match(html, /is-context/);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<(?:script|img)\b/);
  assert.deepEqual(diffLines('--- before\n+++ after\n@@ -1 +1 @@\n-removed\n+<script>literal</script>\n context'), [
    { kind: 'header', text: '--- before' }, { kind: 'header', text: '+++ after' },
    { kind: 'header', text: '@@ -1 +1 @@' }, { kind: 'remove', text: '-removed' },
    { kind: 'add', text: '+<script>literal</script>' }, { kind: 'context', text: ' context' },
  ]);
});

test('all message roles, tool calls and tool result IDs are rendered as escaped text', () => {
  const html = messageHtml({ role: 'assistant', content: '<img src=x onerror=alert(1)>\n**plain text**', toolCalls: [{ name: '<script>tool</script>', args: { input: '</pre><script>bad()</script>' } }], toolCallId: '<svg onload=alert(1)>' });
  assert.match(html, /is-assistant/); assert.match(html, /工具调用/); assert.match(html, /调用 ID/);
  assert.match(html, /&lt;img/); assert.match(html, /&lt;\/pre&gt;/);
  assert.doesNotMatch(html, /<(?:img|script|svg)\b/);
  assert.match(messageHtml({ role: 'user', content: 'hello' }), /is-user/);
  assert.match(messageHtml({ role: 'tool', content: '{}' }), /is-tool/);
  assert.match(messageHtml({ role: '\"><img src=x>', content: '' }), /is-unknown/);
});

test('timeline joins persisted events and sessions in time order without crossing scopes or inventing progress', () => {
  const state = { events: [
    { id: 'e1', scopeKey: 'a', createdAt: 10, payload: { text: '<a>' } },
    { id: 'e2', scopeKey: 'b', createdAt: 50, payload: { prompt: 'other' } },
    { id: 'bad', scopeKey: 'a', createdAt: NaN },
  ], sessions: [{ id: 's1', scopeKey: 'a', updatedAt: 20 }] };
  assert.deepEqual(runtimeTimeline(state, 'a').map(row => [row.kind, row.value.id]), [['session', 's1'], ['event', 'e1']]);
  assert.equal(eventText(state.events[0]), '<a>');
  assert.equal(eventText(state.events[1]), 'other');
  assert.equal(eventText({ payload: { event: 'webhook' } }), '{\n  "event": "webhook"\n}');
});

test('project timeline groups pointer-only sessions by exact scope and orders each group by persisted activity', () => {
  const state = {
    events: [
      { id: 'e1', scopeKey: 'runner-a:project', createdAt: 10 },
      { id: 'e2', scopeKey: 'runner-b:project', createdAt: 30 },
      { id: 'bad', scopeKey: 'runner-a:project', createdAt: NaN },
    ],
    sessions: [
      { id: 's1', scopeKey: 'runner-a:project', updatedAt: 40, harness: 'codex', lastSummary: 'Tests passed' },
      { id: 's2', scopeKey: 'runner-b:project', updatedAt: 20, harness: 'claude' },
    ],
  };
  assert.deepEqual(runtimeTimelineGroups(state).map(group => [group.scopeKey, group.rows.map(row => row.value.id)]), [
    ['runner-a:project', ['s1', 'e1']], ['runner-b:project', ['e2', 's2']],
  ]);
  assert.deepEqual(runtimeTimelineGroups(state, 'runner-b:project').map(group => group.scopeKey), ['runner-b:project']);
  assert.deepEqual(runtimeTimelineGroups(undefined), []);
});

test('session inspection accepts direct and wrapped pointers without requiring or inventing message history', () => {
  const pointer = {
    id: 's1', scopeKey: 'taishi:homeagent', status: 'idle', harness: 'codex',
    vendorSessionId: '<thread-id>', worktreePath: 'E:/repo/worktree', branchName: 'homeagent/run',
    lastSummary: '<script>literal summary</script>', lastDiffStat: '1 file changed, 2 insertions(+)', turnCount: 3,
  };
  assert.equal(sessionPointer(pointer), pointer);
  assert.equal(sessionPointer({ session: pointer }), pointer);
  assert.equal(Object.hasOwn(sessionPointer(pointer), 'messages'), false);
  assert.deepEqual(sessionFacts(pointer), [
    { label: '本地引擎', text: 'Codex' }, { label: 'Runner 会话 ID', text: '<thread-id>' },
    { label: '工作树 / 目录', text: 'E:/repo/worktree' }, { label: '分支', text: 'homeagent/run' },
    { label: '累计轮数', text: '3' },
  ]);
  assert.equal(sessionFacts({}).every(fact => fact.text === '尚未上报'), true);
  assert.equal(sessionFacts({ turnCount: 0 }).at(-1)?.text, '0');
  for (const turnCount of [-1, Infinity, NaN, '3']) assert.equal(sessionFacts({ turnCount }).at(-1)?.text, '尚未上报');
  for (const response of [undefined, [], {}, { id: 's1' }, { session: { scopeKey: 'a' } }]) assert.throws(() => sessionPointer(response));
  assert.equal(harnessLabel('claude'), 'Claude Code'); assert.equal(harnessLabel('pi'), 'Pi');
  assert.equal(harnessLabel('__proto__'), '__proto__');
});

test('session facts place a reported model between the local engine and Runner session ID', () => {
  assert.deepEqual(sessionFacts({
    harness: 'claude', model: 'claude/opus-4.5', vendorSessionId: 'claude-session',
    worktreePath: 'E:/repo/worktree', branchName: 'homeagent/run', turnCount: 2,
  }), [
    { label: '本地引擎', text: 'Claude Code' }, { label: '模型', text: 'claude/opus-4.5' },
    { label: 'Runner 会话 ID', text: 'claude-session' }, { label: '工作树 / 目录', text: 'E:/repo/worktree' },
    { label: '分支', text: 'homeagent/run' }, { label: '累计轮数', text: '2' },
  ]);
});

test('session facts omit an absent, empty or non-string model without changing the other facts', () => {
  const session = { harness: 'codex', vendorSessionId: 'codex-session', turnCount: 0 };
  const expected = sessionFacts(session);
  assert.equal(expected.some(fact => fact.label === '模型'), false);
  for (const model of [undefined, null, '', false, true, 0, 42, {}, [], ['claude/opus-4.5']]) {
    assert.deepEqual(sessionFacts({ ...session, model }), expected, `model: ${JSON.stringify(model)}`);
  }
});

test('event submission preserves chosen CLI and applies isolation only to new sessions', () => {
  const base = { scopeKey: 'taishi:homeagent', text: '  Check tests  ' }, sessionId = randomUUID();
  assert.deepEqual(eventInput(base), { scopeKey: base.scopeKey, text: 'Check tests', isolatedWorktree: true });
  for (const harness of ['claude', 'codex', 'pi']) assert.deepEqual(eventInput({ ...base, harness, isolatedWorktree: false, sessionId }), {
    scopeKey: base.scopeKey, text: 'Check tests', harness, sessionId,
  });
  assert.equal(eventInput({ ...base, isolatedWorktree: false }).isolatedWorktree, false);
  assert.equal(Object.hasOwn(eventInput({ ...base, harness: '', sessionId: '' }), 'harness'), false);
  assert.equal(eventInput({ ...base, scopeKey: 'proj:device:project' }).scopeKey, 'proj:device:project');
  for (const values of [{ text: '' }, { text: 'x'.repeat(8001) }, { text: 'bad\0text' }, { harness: 'unsupported' }, { scopeKey: 'unbound' }, { sessionId: 'bad\nID' }, { sessionId: 's1' }]) assert.throws(() => eventInput({ ...base, ...values }));
});

test('memory paths remain relative, canonical and portable across Windows and Linux', () => {
  assert.equal(memoryPath(' memory.md '), 'MEMORY.md');
  assert.equal(memoryPath('notes/topic.md'), 'notes/topic.md');
  for (const path of ['', '/etc/passwd', '../secret', 'a/../b', 'a//b', 'C:/keys', 'a\\b', 'a\0b', 'a\nb', 'a.', 'a /b', 'CON', 'nul.md', '.homeagent-tmp-file']) assert.throws(() => memoryPath(path), undefined, path);
});

test('memory size limits count UTF-8 bytes and logical lines without rejecting a final newline', () => {
  assert.deepEqual(memoryStats('中文\r\nx\n'), { lines: 2, bytes: 10 });
  assert.equal(validateMemory('x\n'.repeat(200), 'MEMORY.md').lines, 200);
  assert.equal(validateMemory('x'.repeat(25600), 'MEMORY.md').bytes, 25600);
  assert.throws(() => validateMemory('x\n'.repeat(201), 'MEMORY.md'));
  assert.throws(() => validateMemory('中'.repeat(9000), 'memory.md'));
  assert.throws(() => validateMemory('xxx', 'MEMORY.md', { memoryIndexBytes: 2 }));
  assert.throws(() => validateMemory('x'.repeat(256 * 1024 + 1), 'notes/topic.md'));
  assert.throws(() => validateMemory('rewrite archive', 'archives/session.json'));
  assert.throws(() => validateMemory('x\0y', 'MEMORY.md'));
});

test('late memory responses cannot replace another scope, another file or a dirty revision', () => {
  const request = { scopeKey: 'scope-a', path: 'MEMORY.md', revision: 1 };
  assert.equal(shouldApplyMemoryResponse(request, { ...request }), true);
  assert.equal(shouldApplyMemoryResponse(request, { ...request, scopeKey: 'scope-b' }), false);
  assert.equal(shouldApplyMemoryResponse(request, { ...request, path: 'notes/topic.md' }), false);
  assert.equal(shouldApplyMemoryResponse(request, { ...request, revision: 2 }), false);
});

test('scope setup preserves exact device-project identity and defaults to conservative autonomous rights', () => {
  const devices = [{ id: 'd1', projects: [{ id: 'same' }] }, { id: 'd2', projects: [{ id: 'same' }] }, { id: 'assist', assistSessionId: 'temporary', projects: [{ id: 'p' }] }];
  assert.deepEqual(scopeInput({ scopeKey: 'proj:a', deviceId: 'd2', projectId: 'same', enabled: true }, devices), { scopeKey: 'proj:a', deviceId: 'd2', projectId: 'same', enabled: true, allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true });
  assert.equal(scopeInput({ scopeKey: 'runner-id:project_slug', deviceId: 'd2', projectId: 'same' }, devices).scopeKey, 'runner-id:project_slug');
  assert.throws(() => scopeInput({ scopeKey: 'proj:a', deviceId: 'd1', projectId: 'missing' }, devices));
  assert.throws(() => scopeInput({ scopeKey: 'proj:a', deviceId: 'assist', projectId: 'p' }, devices));
  assert.throws(() => scopeInput({ scopeKey: 'a', deviceId: 'd1', projectId: 'same' }, devices));
  assert.throws(() => scopeInput({ scopeKey: '../scope', deviceId: 'd1', projectId: 'same' }, devices));
  assert.throws(() => scopeInput({ scopeKey: `runner:${'x'.repeat(120)}`, deviceId: 'd1', projectId: 'same' }, devices));
});

test('interval schedules reject zero, fractional, unsafe and overly frequent intervals', () => {
  const base = { scopeKey: 'runner:project', prompt: 'Check the result', mode: 'interval' };
  assert.deepEqual(timerInput({ ...base, intervalSec: '3600', cronExpr: '* * * * *' }), { scopeKey: base.scopeKey, prompt: 'Check the result', intervalSec: 3600 });
  for (const intervalSec of ['', '0', '-1', '59', '60.5', 'Infinity', 'NaN', '31536001']) assert.throws(() => timerInput({ ...base, intervalSec }));
  assert.throws(() => timerInput({ ...base, prompt: ' ', intervalSec: '60' }));
});

test('Cron and one-time schedules require valid fields and a future timestamp', () => {
  const base = { scopeKey: 'runner:project', prompt: 'Check the result' };
  assert.deepEqual(timerInput({ ...base, mode: 'cron', cronExpr: '*/15  9-17 * * 1-5', intervalSec: 3600 }), { scopeKey: base.scopeKey, prompt: 'Check the result', cronExpr: '*/15 9-17 * * 1-5' });
  for (const cronExpr of ['* * * *', '*/0 * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '* 17-9 * * *', '* * * * MON', '* * * * $(bad)']) assert.throws(() => timerInput({ ...base, mode: 'cron', cronExpr }));
  const nextRunAt = '2027-01-01T00:00:00.000Z';
  assert.equal(timerInput({ ...base, mode: 'once', nextRunAt }, 1).nextRunAt, Date.parse(nextRunAt));
  assert.throws(() => timerInput({ ...base, mode: 'once', nextRunAt: 'invalid' }));
  assert.throws(() => timerInput({ ...base, mode: 'once', nextRunAt }, Date.parse(nextRunAt)));
});

test('optional timer probes use bounded executable/argv records and never an inferred shell string', () => {
  const base = { scopeKey: 'runner:project', prompt: 'Check changes', mode: 'interval', intervalSec: 3600 };
  assert.deepEqual(timerInput({ ...base, precheckExecutable: 'git', precheckArgs: '["status","--porcelain"]', precheckCwd: 'src' }).precheck, { executable: 'git', args: ['status', '--porcelain'], cwd: 'src', timeoutMs: 10000 });
  assert.throws(() => timerInput({ ...base, precheckExecutable: 'git', precheckArgs: 'status --porcelain' }));
  assert.throws(() => timerInput({ ...base, precheckExecutable: 'git', precheckArgs: '[1]' }));
  assert.throws(() => timerInput({ ...base, precheckExecutable: 'git', precheckArgs: '{}'}));
  assert.throws(() => timerInput({ ...base, precheckExecutable: 'git', precheckArgs: JSON.stringify(Array(65).fill('x')) }));
  assert.throws(() => timerInput({ ...base, precheckArgs: '["status"]' }));
  assert.throws(() => timerInput({ ...base, precheckExecutable: 'git\nother', precheckArgs: '[]' }));
});

test('OAuth consent retains exact project choices while filtering obsolete task and role controls', () => {
  const html = consentFormView({ clientName: '<client>', redirectUri: 'https://client.example/<callback>', requestId: 'request', csrf: 'csrf', message: '', scopes: [{ id: 'read', checked: true }, { id: 'removed-scope', checked: true }], devices: [{ id: 'device', name: 'Device', checked: true }], projects: [{ value: 'device:project', deviceId: 'device', deviceName: 'Device', projectId: 'project', projectName: '<Project>', checked: true }] });
  assert.match(html, /name="devices" value="device" checked/);
  assert.match(html, /name="projects" value="device:project" checked/);
  assert.match(html, /name="scopes" value="read" checked/);
  assert.match(html, /&lt;client&gt;/); assert.match(html, /&lt;Project&gt;/);
  assert.doesNotMatch(html, /agentRole|bindingMode|removed-scope|tasks:|calendar:|主管|观察者/);
});

test('reply controls use the newest pointer in the exact scope, including approval recovery', () => {
  const old = { id: 's1', scopeKey: 'runner:project', status: 'waiting_approval', updatedAt: 10 };
  const resumed = { ...old, status: 'idle', updatedAt: 20 };
  assert.equal(replySession({ sessions: [old] }, resumed, old.id, old.scopeKey), resumed);
  assert.equal(replySession({ sessions: [resumed] }, old, old.id, old.scopeKey), resumed);
  assert.equal(replySession({ sessions: [old] }, { ...resumed, loading: true }, old.id, old.scopeKey), old);
  assert.equal(replySession({ sessions: [old] }, { ...resumed, scopeKey: 'other:project' }, old.id, old.scopeKey), old);
  assert.equal(replySession({ sessions: [old] }, undefined, old.id, 'other:project'), undefined);
  const sameTime = { ...old, status: 'idle' };
  assert.equal(replySession({ sessions: [old] }, sameTime, old.id, old.scopeKey), sameTime);
});

test('queue receipts preserve persisted status and reject mismatched or missing event identities', () => {
  const id = randomUUID(), sessionId = randomUUID(), scopeKey = 'runner:project';
  const event = { id, scopeKey, sessionId: null, status: 'pending' };
  assert.deepEqual(eventReceipt({ event, inserted: true }, scopeKey), { eventId: id, scopeKey, sessionId: null, status: 'pending', inserted: true });
  assert.deepEqual(eventReceipt({ ...event, status: 'done', sessionId, inserted: false }, scopeKey), { eventId: id, scopeKey, sessionId, status: 'done', inserted: false });
  for (const response of [{}, { ...event, id: 'invalid' }, { ...event, scopeKey: 'other:project' }, { ...event, sessionId: 'invalid' }, { ...event, status: 'invented' }]) assert.throws(() => eventReceipt(response, scopeKey));
});

test('timer validation keeps the route contract and surfaces actionable server policy errors', () => {
  const base = { scopeKey: 'runner:project', prompt: 'Check changes', mode: 'interval', intervalSec: 60 };
  assert.equal(timerInput(base).intervalSec, 60, 'the server owns probe policy and cron scheduling');
  for (const values of [{ scopeKey: 'unbound' }, { prompt: 'bad\0prompt' }]) assert.throws(() => timerInput({ ...base, ...values }));
  assert.match(runtimeErrorMessage({ code: 'precheck_required', message: 'Schedules more frequent than hourly require a local precheck' }), /变化探测.*3600/);
  assert.match(runtimeErrorMessage({ code: 'approval_expired' }), /过期/);
  assert.match(runtimeErrorMessage({ code: 'approval_consumed' }), /已处理/);
  assert.match(runtimeErrorMessage({ code: 'scope_reconfirmation' }), /重新保存绑定/);
  assert.equal(runtimeErrorMessage({ message: 'Exact server error' }), 'Exact server error');
  assert.match(runtimeErrorMessage(undefined), /重试/);
  assert.match(runtimeView, /name="cronExpr"[^>]*maxlength="100"/);
  assert.match(runtimeView, /每小时内重复执行的计划必须配置变化探测/);
});


function deferred<T = any>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

/** A small DOM contract harness: executes the shipped controller without opening a browser. */
async function runtimeHarness(t: any, initial: { storage?: Record<string, string>; visible?: boolean; configure?: (state: any) => void } = {}) {
  let document: any;
  const documentListeners = new Map<string, Function[]>();
  class Element {
    children: Element[] = []; parent?: Element; attributes = new Map<string, string>(); dataset: Record<string, string> = {};
    listeners = new Map<string, Function[]>(); className = ''; disabled = false; hidden = false; checked = false;
    readOnly = false; required = false; name = ''; id = ''; type = ''; defaultValue = ''; defaultChecked = false;
    scrollTop = 0; scrollHeight = 0; clientHeight = 0;
    private content = ''; private selectedValue: string | undefined;
    constructor(public tagName: string) {}
    get textContent(): string { return this.content + this.children.map(child => child.textContent).join(''); }
    set textContent(value: string) { this.content = String(value); this.replaceChildren(); }
    get value(): string {
      if (this.tagName !== 'select') return this.selectedValue ?? '';
      if (this.selectedValue !== undefined) return this.options.some(option => option.value === this.selectedValue) ? this.selectedValue : '';
      return this.options.find(option => option.attributes.has('selected'))?.value ?? this.options[0]?.value ?? '';
    }
    set value(value: string) { this.selectedValue = String(value); }
    get options(): Element[] { return this.querySelectorAll('option'); }
    get elements() { return { namedItem: (name: string) => this.querySelectorAll('input,select,textarea,button').find(item => item.name === name) }; }
    get classList() {
      const change = (name: string, add: boolean) => { const names = new Set(this.className.split(/\s+/).filter(Boolean)); if (add) names.add(name); else names.delete(name); this.className = [...names].join(' '); return add; };
      return { add: (name: string) => change(name, true), remove: (name: string) => change(name, false), contains: (name: string) => this.className.split(/\s+/).includes(name), toggle: (name: string, force?: boolean) => change(name, force ?? !this.className.split(/\s+/).includes(name)) };
    }
    append(...children: Element[]) { for (const child of children) { if (child.parent) child.parent.children = child.parent.children.filter(item => item !== child); child.parent = this; this.children.push(child); } }
    replaceChildren(...children: Element[]) { for (const child of this.children) child.parent = undefined; this.children = []; if (this.tagName === 'select') this.selectedValue = undefined; this.append(...children); }
    setAttribute(name: string, value: string) {
      value = String(value); this.attributes.set(name, value);
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
      if (['id', 'name', 'class', 'type', 'value'].includes(name)) (this as any)[name === 'class' ? 'className' : name] = value;
    }
    getAttribute(name: string): string | null {
      if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] ?? null;
      if (name === 'class') return this.className || (this.attributes.has(name) ? '' : null);
      if (name === 'id') return this.id || (this.attributes.has(name) ? '' : null);
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name.startsWith('data-')) delete this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())];
      if (name === 'class') this.className = '';
      if (name === 'id') this.id = '';
    }
    contains(target: Element): boolean { return target === this || this.children.some(child => child.contains(target)); }
    matches(selector: string): boolean {
      return selector.split(/,(?![^\[]*\])/).some(part => {
        let rest = part.trim();
        const tag = /^[a-z][\w-]*|^\*/i.exec(rest);
        if (tag) { if (tag[0] !== '*' && this.tagName !== tag[0].toLowerCase()) return false; rest = rest.slice(tag[0].length); }
        if (!tag && !rest) return false;
        while (rest) {
          const token = /^(?:([.#])([\w-]+)|\[([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\])/.exec(rest);
          assert.ok(token, `unsupported harness selector: ${part}`);
          if (token[1] === '.' && !this.classList.contains(token[2]!)) return false;
          if (token[1] === '#' && this.id !== token[2]) return false;
          if (token[3]) {
            const actual = this.getAttribute(token[3]), expected = token[4] ?? token[5] ?? token[6];
            if (actual === null || expected !== undefined && actual !== expected) return false;
          }
          rest = rest.slice(token[0].length);
        }
        return true;
      });
    }
    closest(selector: string): Element | undefined { return this.matches(selector) ? this : this.parent?.closest(selector); }
    focus() { document.activeElement = this; }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    addEventListener(name: string, listener: Function) { this.listeners.set(name, [...this.listeners.get(name) ?? [], listener]); }
    async emit(name: string, details: Record<string, any> = {}) {
      if (name === 'click' && this.disabled) return;
      const event = { ...details, target: this, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; } };
      for (let current: Element | undefined = this; current && !event.propagationStopped; current = current.parent) {
        for (const listener of current.listeners.get(name) ?? []) await listener(event);
      }
      if (!event.propagationStopped) for (const listener of documentListeners.get(name) ?? []) await listener(event);
      if (name === 'click' && !event.defaultPrevented && this.tagName === 'button' && this.type === 'submit') await this.closest('form')?.requestSubmit();
    }
    async requestSubmit() { await this.emit('submit'); }
    reset() { for (const input of this.querySelectorAll('input,select,textarea')) { input.value = input.defaultValue; input.checked = input.defaultChecked; } }
  }
  const body = new Element('body'), stack = [body];
  for (const token of runtimeView.matchAll(/<\/?([a-z][\w-]*)\b[^>]*>|([^<]+)/gi)) {
    if (!token[1]) continue;
    const tag = token[1].toLowerCase();
    if (token[0].startsWith('</')) { assert.equal(stack.at(-1)?.tagName, tag); stack.pop(); continue; }
    const item = new Element(tag), attrs = token[0].slice(tag.length + 1, -1);
    for (const attr of attrs.matchAll(/([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?/g)) {
      const name = attr[1]!, value = attr[2] ?? attr[3] ?? '';
      item.setAttribute(name, value);
      if (['hidden', 'disabled', 'checked', 'required', 'readonly'].includes(name)) (item as any)[name === 'readonly' ? 'readOnly' : name] = true;
    }
    stack.at(-1)!.append(item);
    if (!['input', 'link', 'br', 'hr', 'meta', 'img'].includes(tag)) stack.push(item);
  }
  for (const input of body.querySelectorAll('input,select,textarea')) { input.defaultValue = input.value; input.defaultChecked = input.checked; }
  document = { body, hidden: false, activeElement: body, getElementById: (id: string) => body.querySelector(`#${id}`), createElement: (tag: string) => new Element(tag),
    addEventListener: (name: string, listener: Function) => documentListeners.set(name, [...documentListeners.get(name) ?? [], listener]) };
  const a = 'runner-a:project', b = 'runner-b:project', aSession = randomUUID(), bSession = randomUUID();
  const state: any = {
    enabled: true, configured: true, executionMode: 'local_cli', serverTime: Date.now(), limits: {}, approvals: [], events: [], timers: [], outbox: [],
    scopes: [a, b].map((scopeKey, index) => ({ scopeKey, deviceId: `d${index}`, projectId: 'project', enabled: true })),
    sessions: [{ id: aSession, scopeKey: a, harness: 'codex', status: 'idle', updatedAt: 10 }, { id: bSession, scopeKey: b, harness: 'claude', status: 'idle', updatedAt: 20 }],
  };
  initial.configure?.(state);
  const handlers = new Map<string, Function>(), calls: any[] = [], notifications: any[] = [], acceptedEvents = new Map<string, any>(), sessionDetails = new Map<string, any>();
  let ask = async (_options: any) => true;
  const api = async (url: string, payload?: any, options?: any) => {
    calls.push({ url, payload: payload ? structuredClone(payload) : payload, options });
    if (handlers.has(url)) {
      const response = await handlers.get(url)!(payload, options);
      if (url === '/api/runtime/events' && response?.event) acceptedEvents.set(response.event.id, structuredClone(response.event));
      return response;
    }
    if (url === '/api/runtime/state') return structuredClone(state);
    if (url.startsWith('/api/runtime/events?')) return { events: structuredClone(state.events.filter((event: any) => event.scopeKey === new URLSearchParams(url.split('?')[1]).get('scopeKey'))) };
    if (url.startsWith('/api/runtime/events/')) {
      const id = url.split('?')[0]!.split('/').at(-1), scopeKey = new URLSearchParams(url.split('?')[1]).get('scopeKey');
      const event = state.events.find((item: any) => item.id === id && item.scopeKey === scopeKey) ?? acceptedEvents.get(id!);
      if (!event || event.scopeKey !== scopeKey) throw Object.assign(new Error('Event not found'), { status: 404 });
      return { event: structuredClone(event) };
    }
    if (url.startsWith('/api/runtime/memory?')) return { content: '# Server memory', path: new URLSearchParams(url.split('?')[1]).get('path'), files: [{ path: 'MEMORY.md', bytes: 15 }] };
    if (url.startsWith('/api/runtime/sessions/')) {
      const id = decodeURIComponent(url.split('/').at(-1)!);
      const session = sessionDetails.get(id) ?? state.sessions.find((session: any) => session.id === id);
      if (!session) throw Object.assign(new Error('Session not found'), { status: 404 });
      return structuredClone(session);
    }
    if (url === '/api/runtime/events') { const event = { id: randomUUID(), scopeKey: payload.scopeKey, sessionId: payload.sessionId ?? null, status: 'pending' }; acceptedEvents.set(event.id, event); return { event, inserted: true }; }
    return {};
  };
  const code = (await source('public/runtime-management.js')).replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
  const storage = new Map<string, string>(Object.entries(initial.storage ?? {}));
  const timers = new Map<number, { callback: Function; delay: number }>(), intervals = new Map<number, { callback: Function; delay: number }>();
  let nextTimer = 1;
  const createConsole = runInNewContext(code + '\ncreateRuntimeManagement;', {
    ...runtimeModel, document, window: { addEventListener() {} }, crypto: { randomUUID }, URLSearchParams,
    localStorage: { getItem: (name: string) => storage.get(name) ?? null, setItem: (name: string, value: string) => storage.set(name, String(value)) },
    setTimeout: (callback: Function, delay: number) => { const id = nextTimer++; timers.set(id, { callback, delay }); return id; },
    setInterval: (callback: Function, delay: number) => { const id = nextTimer++; intervals.set(id, { callback, delay }); return id; },
    clearTimeout: (id: number) => timers.delete(id), clearInterval: (id: number) => intervals.delete(id),
    createPushControls: () => ({ refresh: async () => {} }),
    FormData: class { constructor(private form: Element) {} *[Symbol.iterator]() { for (const item of this.form.querySelectorAll('input,select,textarea')) if (item.name && !item.disabled && (!['checkbox', 'radio'].includes(item.type) || item.checked)) yield [item.name, item.value]; } },
  });
  const controller = createConsole({ api, notify: (...args: any[]) => notifications.push(args), ask: (options: any) => ask(options) });
  controller.update({ devices: [{ id: 'd0', name: 'A', projects: [{ id: 'project' }] }, { id: 'd1', name: 'B', projects: [{ id: 'project' }] }] });
  controller.setVisible(initial.visible ?? true); await controller.refresh(); await settle();
  t.after(() => controller.setVisible(false));
  const $ = (id: string) => { const item = document.getElementById(id) as Element | undefined; assert.ok(item, id); return item; };
  const key = (value: string) => { const item = body.querySelector(`[data-runtime-key="${value}"]`); assert.ok(item, value); return item; };
  const session = (id: string) => { const item = $('runtimeHistorySessions').querySelector(`[data-history-session="${id}"]`); assert.ok(item, id); return item; };
  return { $, key, session, sessionDetails, storage, document, state, a, b, aSession, bSession, controller, calls, handlers, notifications, timers, intervals,
    visibility: async (hidden: boolean) => { document.hidden = hidden; for (const listener of documentListeners.get('visibilitychange') ?? []) await listener(); await settle(); },
    setAsk: (handler: typeof ask) => { ask = handler; } };
}


test('runtime polling starts only for the visible management panel and stops when the tab or document is hidden', async t => {
  const h = await runtimeHarness(t, { visible: false });
  const reads = () => h.calls.filter(call => call.url === '/api/runtime/state').length;
  assert.equal(reads(), 0); assert.equal(h.timers.size, 0); assert.equal(h.intervals.size, 0);
  h.controller.setVisible(true); await settle();
  assert.equal(reads(), 1); assert.equal(h.timers.size, 1); assert.equal(h.intervals.size, 1);
  const [id, timer] = [...h.timers][0]!;
  assert.equal(timer.delay, 5000);
  h.timers.delete(id); await timer.callback(); await settle();
  assert.equal(reads(), 2); assert.equal(h.timers.size, 1);
  await h.visibility(true);
  assert.equal(h.timers.size, 0); assert.equal(h.intervals.size, 0);
  const hiddenReads = reads(); await h.controller.refresh();
  assert.equal(reads(), hiddenReads, 'a hidden browser document cannot poll management');
  await h.visibility(false);
  assert.equal(reads(), hiddenReads + 1); assert.equal(h.timers.size, 1);
  h.controller.setVisible(false); await settle();
  assert.equal(h.timers.size, 0); assert.equal(h.intervals.size, 0);
  const inactiveReads = reads(); await h.controller.refresh(); await h.visibility(true); await h.visibility(false);
  assert.equal(reads(), inactiveReads, 'returning to the document while another tab is selected cannot resume management polling');
  h.controller.setVisible(true); await settle();
  assert.equal(reads(), inactiveReads + 1); assert.equal(h.timers.size, 1);
});

test('memory reload confirmation cannot discard edits made while the confirmation was open', async t => {
  const h = await runtimeHarness(t), confirmation = deferred<boolean>(); h.setAsk(() => confirmation.promise);
  h.$('runtimeMemoryContent').value = 'First draft'; await h.$('runtimeMemoryContent').emit('input');
  const before = h.calls.filter(call => call.url.startsWith('/api/runtime/memory?')).length;
  const reload = h.$('runtimeMemoryReload').emit('click');
  h.$('runtimeMemoryContent').value = 'Newer draft'; await h.$('runtimeMemoryContent').emit('input');
  confirmation.resolve(true); await reload; await settle();
  assert.equal(h.$('runtimeMemoryContent').value, 'Newer draft'); assert.equal(h.$('runtimeMemoryDirty').hidden, false);
  assert.equal(h.calls.filter(call => call.url.startsWith('/api/runtime/memory?')).length, before);
});

test('missing scopes do not become writable memory drafts, while a missing file can be saved empty', async t => {
  const h = await runtimeHarness(t);
  for (const [path, code, writable] of [['gone.md', 'scope_not_found', false], ['empty.md', 'memory_not_found', true]] as const) {
    const url = `/api/runtime/memory?${new URLSearchParams({ scopeKey: h.a, path })}`;
    h.handlers.set(url, () => { throw Object.assign(new Error(code), { code, status: 404 }); });
    h.$('runtimeMemoryPath').value = path; await h.$('runtimeMemoryOpen').emit('submit'); await settle();
    assert.equal(h.$('runtimeMemoryContent').disabled, !writable); assert.equal(h.$('runtimeMemorySave').disabled, !writable);
  }
  await h.$('runtimeMemorySave').emit('click'); await settle();
  const saved = h.calls.find(call => call.url === '/api/runtime/memory');
  assert.equal(saved.payload.path, 'empty.md'); assert.equal(saved.payload.content, '');
});

test('late memory loads and saves stay attached to their original scope and file', async t => {
  const h = await runtimeHarness(t), reading = deferred(), saving = deferred();
  const url = `/api/runtime/memory?${new URLSearchParams({ scopeKey: h.a, path: 'notes/a.md' })}`;
  h.handlers.set(url, () => reading.promise);
  h.$('runtimeMemoryPath').value = 'notes/a.md'; await h.$('runtimeMemoryOpen').emit('submit');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change'); await settle();
  h.$('runtimeMemoryContent').value = 'B unsaved'; await h.$('runtimeMemoryContent').emit('input');
  reading.resolve({ path: 'notes/a.md', content: 'A file', files: [{ path: 'notes/a.md', bytes: 6 }] }); await settle();
  assert.equal(h.$('runtimeMemoryContent').value, 'B unsaved');
  h.$('runtimeScope').value = h.a; await h.$('runtimeScope').emit('change'); await settle();
  assert.equal(h.$('runtimeMemoryContent').value, 'A file');
  h.$('runtimeMemoryContent').value = 'A saved'; await h.$('runtimeMemoryContent').emit('input');
  h.handlers.set('/api/runtime/memory', () => saving.promise); await h.$('runtimeMemorySave').emit('click');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change');
  saving.resolve({ saved: true }); await settle();
  assert.equal(h.$('runtimeMemoryContent').value, 'B unsaved'); assert.equal(h.$('runtimeMemoryDirty').hidden, false);
  const saved = h.calls.find(call => call.url === '/api/runtime/memory');
  assert.deepEqual(saved.payload, { scopeKey: h.a, path: 'notes/a.md', content: 'A saved' });
});

test('approval cards show command, diff and TTL, and duplicate clicks cannot submit two decisions', async t => {
  const h = await runtimeHarness(t), deciding = deferred(), id = randomUUID();
  h.state.approvals = [{ id, sessionId: h.aSession, scopeKey: h.a, state: 'pending', decision: null, expiresAt: Date.now() + 60000,
    toolName: 'Bash', toolArgs: { command: 'git push origin HEAD' }, preview: { harness: 'codex', localHarness: true, worktreePath: 'E:/worktree', cmdDigest: 'a'.repeat(64), diffPreview: '--- a/file\n+++ b/file\n+<literal>' } }];
  h.state.approvals.push({ ...h.state.approvals[0], id: randomUUID(), sessionId: randomUUID(), toolName: 'Other session approval' });
  await h.controller.refresh(); await h.session(h.aSession).emit('click'); await settle();
  const inline = h.$('runtimeHistoryThread').querySelector('.runtime-history-turn.is-approval'); assert.ok(inline);
  assert.ok(inline.querySelector('.runtime-approval-card[data-approval-id]'));
  assert.equal(h.$('runtimeApprovals').querySelectorAll('.runtime-approval-card').length, 2);
  assert.equal(h.$('runtimeHistoryThread').querySelectorAll('.runtime-approval-card').length, 1);
  assert.equal(h.$('runtimeHistoryThread').textContent.includes('Other session approval'), false);
  for (const surface of [h.$('runtimeApprovals'), inline]) {
    for (const text of ['git push origin HEAD', 'E:/worktree', '单次命令摘要', '+<literal>', 'TTL']) assert.ok(surface.textContent.includes(text), text);
    assert.equal(surface.querySelectorAll('[id]').length, 0, 'approval surfaces must not introduce duplicate IDs');
  }
  h.handlers.set(`/api/runtime/approvals/${id}/resolve`, () => deciding.promise);
  await h.key(`approval-inline:${id}:approved`).emit('click'); await h.key(`approval:${id}:approved`).emit('click');
  assert.equal(h.calls.filter(call => call.url.endsWith(`/${id}/resolve`)).length, 1);
  for (const prefix of ['approval-inline', 'approval']) {
    assert.equal(h.key(`${prefix}:${id}:approved`).disabled, true);
    assert.equal(h.key(`${prefix}:${id}:approved`).getAttribute('aria-busy'), 'true');
  }
  h.state.approvals = []; deciding.resolve({ call: { id, state: 'resolved', decision: 'approved' } }); await settle();
  assert.equal(h.$('runtimeApprovalCount').textContent, '0');
});

test('timer inspection retains probe receipts and a late create response cannot reset another project draft', async t => {
  const h = await runtimeHarness(t), creating = deferred();
  h.state.timers = [{ id: randomUUID(), scopeKey: h.a, kind: 'follow_up', prompt: 'Check changes', enabled: false,
    nextRunAt: Date.now(), intervalSec: 3600, followupDepth: 2, precheck: { executable: 'git', args: ['status', '--porcelain'] }, lastHash: 'a'.repeat(64) }];
  await h.controller.refresh();
  for (const text of ['计划时间（已暂停）', '上次探测指纹', 'a'.repeat(64), '连续后续唤醒']) assert.ok(h.$('runtimeTimers').textContent.includes(text), text);
  const prompt = h.$('runtimeTimerForm').elements.namedItem('prompt')!; prompt.value = 'A timer';
  h.handlers.set('/api/runtime/timers', () => creating.promise); const posting = h.$('runtimeTimerForm').emit('submit');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change'); await settle();
  prompt.value = 'B timer draft'; creating.resolve({}); await posting; await settle();
  assert.equal(h.$('runtimeScope').value, h.b); assert.equal(prompt.value, 'B timer draft');
  assert.equal(h.$('runtimeTimerStatus').textContent, ''); assert.ok(h.notifications.some(args => args[0].includes(h.a)));
});

test('a poll captured before timer deletion cannot resurrect its card while the next read is pending', async t => {
  const h = await runtimeHarness(t), id = randomUUID(), polling = deferred(), fresh = deferred();
  h.state.timers = [{ id, scopeKey: h.a, kind: 'schedule', prompt: 'Delete this timer', enabled: true, nextRunAt: Date.now(), intervalSec: 3600 }];
  await h.controller.refresh();
  const old = structuredClone(h.state); let reads = 0;
  h.handlers.set('/api/runtime/state', () => ++reads === 1 ? polling.promise : fresh.promise);
  const poll = h.controller.refresh();
  await h.key(`timer-delete:${id}`).emit('click'); await settle();
  assert.equal(h.$('runtimeTimers').textContent.includes('Delete this timer'), false);
  polling.resolve(old); await poll; await settle();
  assert.equal(h.$('runtimeTimers').textContent.includes('Delete this timer'), false);
  h.state.timers = []; fresh.resolve(structuredClone(h.state)); await settle();
});

test('a timer toggle updates the current snapshot after a concurrent poll even when resynchronization fails', async t => {
  const h = await runtimeHarness(t), id = randomUUID(), toggling = deferred();
  h.state.timers = [{ id, scopeKey: h.a, kind: 'schedule', prompt: 'Toggle this timer', enabled: true, nextRunAt: Date.now(), intervalSec: 3600 }];
  await h.controller.refresh();
  h.handlers.set(`/api/runtime/timers/${id}`, () => toggling.promise);
  await h.key(`timer-toggle:${id}`).emit('click'); await settle();
  await h.controller.refresh();
  h.handlers.set('/api/runtime/state', () => { throw new Error('Offline after timer acceptance'); });
  toggling.resolve({ ...h.state.timers[0], enabled: false }); await settle();
  assert.ok(h.$('runtimeTimers').textContent.includes('已暂停'));
  assert.equal(h.key(`timer-toggle:${id}`).disabled, true);
});

test('an accepted approval releases its request indicator before the next state read finishes', async t => {
  const h = await runtimeHarness(t), id = randomUUID(), polling = deferred();
  h.state.approvals = [{ id, sessionId: h.aSession, scopeKey: h.a, state: 'pending', decision: null, expiresAt: Date.now() + 60000,
    toolName: 'Bash', toolArgs: { command: 'git push' }, preview: {} }];
  await h.controller.refresh(); h.handlers.set('/api/runtime/state', () => polling.promise);
  await h.key(`approval:${id}:approved`).emit('click'); await settle();
  assert.equal(h.key(`approval:${id}:approved`).disabled, true);
  assert.equal(h.key(`approval:${id}:approved`).attributes.get('aria-busy'), 'false');
  assert.equal(h.$('runtimeApprovalCount').textContent, '0');
  h.state.approvals = []; polling.resolve(structuredClone(h.state)); await settle();
});

test('history search and reads are read-only and retain literal messages, tool calls and outcomes', async t => {
  const h = await runtimeHarness(t), eventId = randomUUID();
  h.handlers.set('/api/runtime/sessions/' + h.aSession, () => ({ ...h.state.sessions[0], messages: [
    { role: 'user', content: '<img src=x onerror=bad()>' },
    { role: 'assistant', content: 'Inspecting', toolCalls: [{ id: 'call', name: 'read_file', args: { path: '<literal>.txt' } }] },
    { role: 'tool', content: '</pre><script>output</script>', toolCallId: 'call' },
  ] }));
  h.state.events = [{ id: eventId, scopeKey: h.a, sessionId: h.aSession, status: 'done', createdAt: 100, payload: { text: 'Check tests', access: 'native_full' } }];
  h.state.outbox = [{ id: randomUUID(), scopeKey: h.a, sessionId: h.aSession, kind: 'outcome', status: 'sent', dedupeKey: 'outcome:' + eventId, createdAt: 110, payload: { text: '<svg>Passed</svg>' } }];
  await h.controller.refresh();
  h.$('runtimeHistorySearch').value = h.aSession; await h.$('runtimeHistorySearch').emit('input');
  assert.deepEqual(h.$('runtimeHistorySessions').querySelectorAll('[data-history-session]').map(item => item.dataset.historySession), [h.aSession]);
  await h.session(h.aSession).emit('click'); await settle();
  const thread = h.$('runtimeHistoryThread');
  assert.equal(thread.dataset.historySession, h.aSession);
  assert.equal(thread.querySelectorAll('.runtime-history-turn').length, 5);
  for (const text of ['<img src=x onerror=bad()>', '<literal>.txt', '</pre><script>output</script>', '<svg>Passed</svg>', '完全访问', '尚未上报']) assert.ok(thread.textContent.includes(text), text);
  assert.equal(thread.querySelectorAll('img,script,svg,textarea,input').length, 0);
  assert.equal(h.document.getElementById('runtimeEventForm'), undefined);
  assert.equal(h.calls.some(call => call.url === '/api/runtime/events'), false);
});

test('late history reads cannot replace a more recently selected session', async t => {
  const h = await runtimeHarness(t), reading = deferred();
  h.handlers.set('/api/runtime/sessions/' + h.aSession, () => reading.promise);
  await h.session(h.aSession).emit('click');
  await h.session(h.bSession).emit('click'); await settle();
  reading.resolve(h.state.sessions[0]); await settle();
  assert.equal(h.$('runtimeHistoryThread').dataset.historySession, h.bSession);
  assert.match(h.$('runtimeHistoryThread').textContent, /Claude Code/);
  assert.equal(h.calls.some(call => call.url === '/api/runtime/events'), false);
});

test('history failures have a retry and a mismatched scope cannot be rendered', async t => {
  const h = await runtimeHarness(t);
  h.handlers.set('/api/runtime/sessions/' + h.aSession, () => ({ ...h.state.sessions[0], scopeKey: h.b, messages: [{ role: 'user', content: 'wrong scope' }] }));
  await h.session(h.aSession).emit('click'); await settle();
  assert.match(h.$('runtimeHistoryThread').textContent, /不匹配/);
  assert.equal(h.$('runtimeHistoryThread').textContent.includes('wrong scope'), false);
  h.handlers.delete('/api/runtime/sessions/' + h.aSession);
  await h.key('history-session-retry:' + h.aSession).emit('click'); await settle();
  assert.doesNotMatch(h.$('runtimeHistoryThread').textContent, /不匹配/);
});

test('scope setup opens from management and saves the exact bound project without stealing a later selection', async t => {
  const h = await runtimeHarness(t), saving = deferred();
  h.controller.openScopes(); assert.equal((h.$('runtimeScopeSetup') as any).open, true);
  const form = h.$('runtimeScopeForm');
  form.elements.namedItem('scopeKey')!.value = h.a; form.elements.namedItem('deviceId')!.value = 'd0';
  await h.$('runtimeScopeDevice').emit('change'); form.elements.namedItem('projectId')!.value = 'project';
  h.handlers.set('/api/runtime/scopes', () => saving.promise);
  const save = form.emit('submit');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change');
  saving.resolve({}); await save; await settle();
  assert.equal(h.$('runtimeScope').value, h.b);
  assert.deepEqual(h.calls.find(call => call.url === '/api/runtime/scopes').payload, { scopeKey: h.a, deviceId: 'd0', projectId: 'project', enabled: true, allowWrites: false, allowExecution: false, allowGit: false, worktreeOnly: true });
});

test('failed state reads disable mutations and a retry preserves project memory drafts', async t => {
  const h = await runtimeHarness(t);
  h.$('runtimeMemoryContent').value = 'Keep this draft'; await h.$('runtimeMemoryContent').emit('input');
  h.handlers.set('/api/runtime/state', () => { throw new Error('Offline'); });
  await assert.rejects(h.controller.refresh());
  assert.equal(h.$('runtimeScopeSave').disabled, true); assert.equal(h.$('runtimeMemorySave').disabled, true);
  assert.equal(h.$('runtimeRetry').hidden, false);
  h.handlers.delete('/api/runtime/state'); await h.$('runtimeRetry').emit('click'); await settle();
  assert.equal(h.$('runtimeMemoryContent').value, 'Keep this draft'); assert.equal(h.$('runtimeMemorySave').disabled, false);
  assert.equal(h.$('runtimeError').hidden, true);
});

test('approvals from every project remain accessible after removing the conversation page', async t => {
  const h = await runtimeHarness(t), id = randomUUID();
  h.state.approvals = [{ id, scopeKey: h.b, sessionId: h.bSession, state: 'pending', decision: null, expiresAt: Date.now() + 60000, toolName: 'Bash', preview: { command: 'git status' } }];
  await h.controller.refresh();
  assert.equal(h.$('runtimeScope').value, h.a); assert.ok(h.$('runtimeApprovals').textContent.includes('B / project'));
  await h.key('approval:' + id + ':approved').emit('click'); await settle();
  assert.equal(h.calls.filter(call => call.url === '/api/runtime/approvals/' + id + '/resolve').length, 1);
});

test('legacy full remains project-directory approval mode while native_full has its own payload and history facts', () => {
  const scopeKey = 'runner-a:project', sessionId = randomUUID(), base = { scopeKey, text: 'Inspect this turn', harness: 'pi', model: nativeModelId, thinking: 'high' };
  assert.equal(runtimeModel.accessLabel('full'), '项目目录（审批）'); assert.equal(runtimeModel.accessLabel('worktree'), '审批模式'); assert.equal(runtimeModel.accessLabel('native_full'), '完全访问');
  for (const isolatedWorktree of [true, false]) {
    assert.deepEqual(eventInput({ ...base, access: 'full', isolatedWorktree }), { ...base, access: 'full', isolatedWorktree: false });
    assert.deepEqual(eventInput({ ...base, access: 'native_full', isolatedWorktree }), { ...base, access: 'native_full', isolatedWorktree });
    assert.deepEqual(eventInput({ ...base, sessionId, access: 'native_full', isolatedWorktree }), { ...base, sessionId, access: 'native_full' });
  }
  assert.throws(() => eventInput({ scopeKey, text: base.text, access: 'native_full' }), /引擎/);
  for (const access of ['full', 'native_full']) {
    const events = [{ id: randomUUID(), sessionId, scopeKey, createdAt: 10, status: 'done', payload: { text: base.text, access, harness: 'pi' } }];
    const session = { id: sessionId, scopeKey, harness: 'pi' };
    assert.equal(sessionFacts(session, events).find(fact => fact.label === '访问模式')?.text, runtimeModel.accessLabel(access));
    assert.equal(runtimeModel.agentThreadTurns({ session, events })[0]?.access, access);
  }
});
