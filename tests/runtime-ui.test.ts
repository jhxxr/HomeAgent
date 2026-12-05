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
import { runtimeView } from '../src/server/runtime-view.js';

const source = (file: string) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('the shipped dashboard defaults to the three-column runtime and retains operational device controls', () => {
  assert.match(dashboard, /class="console-nav-button is-selected" data-console-view="runtime"/);
  assert.match(dashboard, /id="console-view-runtime"[^>]*data-console-panel="runtime"[^>]*>/);
  assert.doesNotMatch(/id="console-view-runtime"[^>]*>/.exec(dashboard)![0], /\bhidden\b/);
  assert.match(dashboard, /id="console-view-overview"[^>]*\bhidden\b/);
  for (const id of ['runtimeScopeForm', 'runtimeApprovals', 'runtimeEventForm', 'runtimeEventHarness', 'runtimeEventIsolated', 'runtimeTimeline', 'runtimeTimelineFilter', 'runtimeSessionPanel', 'runtimeMemoryOrigin', 'runtimeMemoryContent', 'runtimeMemoryNew', 'runtimeTimerForm', 'runtimeOutbox', 'runtimePushControls', 'devices', 'pair', 'devicePermissionForm', 'authorizationPermissionForm', 'assistInviteForm', 'assistSessions', 'jobs', 'jobOutput', 'authorizations', 'tokens', 'sessions', 'audit', 'oauthClients']) assert.ok(dashboard.includes(`id="${id}"`), id);
  assert.match(dashboard, /\/assets\/runtime.css/);
  assert.match(dashboard, /\/assets\/dashboard.js/);
  assert.doesNotMatch(dashboard, /kanban|tasks:|calendar:|name="(?:agentRole|bindingMode|taskScopes)"/);
  assert.doesNotMatch(dashboard, /\son[a-z]+\s*=|<script(?![^>]*\bsrc=)|\sstyle\s*=/i);
  const ids = [...dashboard.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'all dashboard controls need unique IDs');
  const pattern = /name="scopeKey"[^>]*pattern="([^"]+)"/.exec(dashboard)![1]!;
  const accepts = new RegExp(`^(?:${pattern})$`, 'v');
  for (const scopeKey of ['taishi:homeagent', 'runner-id:project_slug', 'proj:device-id:project-id', 'dev:device-id']) assert.equal(accepts.test(scopeKey), true, scopeKey);
  for (const scopeKey of ['project', '../runner:project', 'runner:', ':project', 'runner:project with spaces']) assert.equal(accepts.test(scopeKey), false, scopeKey);
  assert.match(dashboard, /name="isolatedWorktree"[^>]*type="checkbox"[^>]*\bchecked\b/);
  for (const harness of ['claude', 'codex', 'pi']) assert.ok(dashboard.includes(`value="${harness}"`));
  assert.match(dashboard, /Runner 在本机调用/);
  assert.match(dashboard, /无需 Server 模型 API/);
  assert.match(dashboard, /下一次运行会同步到 Runner 本地的 \.homeagent\/MEMORY\.md/);
});

test('controller imports are acyclic and share the existing CSRF-aware API helper', async () => {
  assert.equal(typeof (await import('../public/runtime.js')).createRuntimeConsole, 'function');
  const [controller, entry, consoleSource, permissionSource, consentSource] = await Promise.all(['public/runtime.js', 'public/dashboard.js', 'public/console.js', 'public/permissions.js', 'public/consent.js'].map(source));
  assert.match(entry, /import \{ createRuntimeConsole \} from '\.\/runtime.js'/);
  assert.match(entry, /createRuntimeConsole\(\{ api, notify, ask \}\)/);
  assert.match(controller, /createPushControls\(\{ api, notify \}\)/);
  assert.match(entry, /'x-csrf-token': csrf/);
  assert.match(entry, /credentials: 'same-origin'/);
  assert.match(entry, /\['GET', 'POST', 'DELETE'\]/);
  assert.doesNotMatch(controller, /from '\.\/(?:dashboard|console)\.js'|\bfetch\(/);
  for (const contents of [entry, consoleSource, permissionSource, consentSource]) assert.doesNotMatch(contents, /kanban|tasks:|calendar:|agentRole|bindingMode|taskScopes/);
  for (const contents of [controller, entry, consoleSource]) for (const match of contents.matchAll(/from '(\.\/[^']+)'/g)) await source(`public/${match[1]!.slice(2)}`);
  assert.match(controller, /visible && !document.hidden && initialized/);
  assert.match(controller, /setTimeout\([^\n]*5000\)/);
  assert.match(controller, /resolving\.has\(id\)/);
  assert.match(controller, /method: 'DELETE'/);
  assert.doesNotMatch(controller, /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|会话消息格式无效/);
  assert.match(controller, /sessionPointer\(await api\(/);
  assert.match(controller, /eventInput\(\{[^\n]*harness:[^\n]*isolatedWorktree:/);
  assert.match(controller, /api\('\/api\/runtime\/events', \{ \.\.\.payload, dedupeKey:/);
  assert.match(controller, /api\(`\/api\/runtime\/approvals\/\$\{encodeURIComponent\(id\)\}\/resolve`, \{ decision \}\)/);
});

test('runtime styles include narrow-screen layout, usable touch targets, and reduced motion', async () => {
  const css = await source('public/runtime.css');
  assert.match(css, /\.runtime-columns[^}]*grid-template-columns:/);
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.doesNotMatch(css, /https?:|@import|url\(/);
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
async function runtimeHarness(t: any) {
  let document: any;
  class Element {
    children: Element[] = []; parent?: Element; attributes = new Map<string, string>(); dataset: Record<string, string> = {};
    listeners = new Map<string, Function[]>(); className = ''; disabled = false; hidden = false; checked = false;
    readOnly = false; required = false; name = ''; id = ''; type = ''; defaultValue = ''; defaultChecked = false;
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
    get options(): Element[] { return this.children.filter(child => child.tagName === 'option'); }
    get elements() { return { namedItem: (name: string) => this.querySelectorAll('input,select,textarea,button').find(item => item.name === name) }; }
    get classList() {
      const change = (name: string, add: boolean) => { const names = new Set(this.className.split(/\s+/).filter(Boolean)); if (add) names.add(name); else names.delete(name); this.className = [...names].join(' '); return add; };
      return { add: (name: string) => change(name, true), remove: (name: string) => change(name, false), toggle: (name: string, force?: boolean) => change(name, force ?? !this.className.split(/\s+/).includes(name)) };
    }
    append(...children: Element[]) { for (const child of children) { if (child.parent) child.parent.children = child.parent.children.filter(item => item !== child); child.parent = this; this.children.push(child); } }
    replaceChildren(...children: Element[]) { for (const child of this.children) child.parent = undefined; this.children = []; if (this.tagName === 'select') this.selectedValue = undefined; this.append(...children); }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
    }
    removeAttribute(name: string) { this.attributes.delete(name); }
    contains(target: Element): boolean { return target === this || this.children.some(child => child.contains(target)); }
    closest(tag: string): Element | undefined { return this.tagName === tag ? this : this.parent?.closest(tag); }
    focus() { document.activeElement = this; }
    querySelectorAll(selector: string): Element[] {
      const matches = (item: Element) => selector.split(',').some(part => {
        const attribute = /^\[data-([a-z-]+)\]$/.exec(part);
        return attribute ? Object.hasOwn(item.dataset, attribute[1]!.replace(/-([a-z])/g, (_, char) => char.toUpperCase())) : item.tagName === part;
      });
      return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    addEventListener(name: string, listener: Function) { this.listeners.set(name, [...this.listeners.get(name) ?? [], listener]); }
    async emit(name: string) { for (const listener of this.listeners.get(name) ?? []) await listener({ preventDefault() {}, target: this }); }
    reset() { for (const input of this.querySelectorAll('input,select,textarea')) { input.value = input.defaultValue; input.checked = input.defaultChecked; } }
  }
  const body = new Element('body'), ids = new Map<string, Element>(), stack = [body];
  for (const token of runtimeView.matchAll(/<\/?([a-z][\w-]*)\b[^>]*>|([^<]+)/gi)) {
    if (!token[1]) continue;
    const tag = token[1].toLowerCase();
    if (token[0].startsWith('</')) { assert.equal(stack.at(-1)?.tagName, tag); stack.pop(); continue; }
    const item = new Element(tag), attrs = token[0].slice(tag.length + 1, -1);
    for (const attr of attrs.matchAll(/([\w-]+)(?:="([^"]*)"|'([^']*)')?/g)) {
      const name = attr[1]!, value = attr[2] ?? attr[3] ?? '';
      item.setAttribute(name, value);
      if (['id', 'name', 'class', 'type', 'value'].includes(name)) (item as any)[name === 'class' ? 'className' : name] = value;
      if (['hidden', 'disabled', 'checked', 'required', 'readonly'].includes(name)) (item as any)[name === 'readonly' ? 'readOnly' : name] = true;
    }
    if (item.id) ids.set(item.id, item);
    stack.at(-1)!.append(item);
    if (!['input', 'link', 'br', 'hr', 'meta', 'img'].includes(tag)) stack.push(item);
  }
  for (const input of body.querySelectorAll('input,select,textarea')) { input.defaultValue = input.value; input.defaultChecked = input.checked; }
  document = { hidden: false, activeElement: body, getElementById: (id: string) => ids.get(id), createElement: (tag: string) => new Element(tag), addEventListener() {} };
  const a = 'runner-a:project', b = 'runner-b:project', aSession = randomUUID(), bSession = randomUUID();
  const state: any = {
    enabled: true, configured: true, executionMode: 'local_cli', serverTime: Date.now(), limits: {}, approvals: [], events: [], timers: [], outbox: [],
    scopes: [a, b].map((scopeKey, index) => ({ scopeKey, deviceId: `d${index}`, projectId: 'project', enabled: true })),
    sessions: [{ id: aSession, scopeKey: a, harness: 'codex', status: 'idle', updatedAt: 10 }, { id: bSession, scopeKey: b, harness: 'claude', status: 'idle', updatedAt: 20 }],
  };
  const handlers = new Map<string, Function>(), calls: any[] = [], notifications: any[] = [], acceptedEvents = new Map<string, any>();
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
    if (url.startsWith('/api/runtime/sessions/')) return structuredClone(state.sessions.find((session: any) => session.id === url.split('/').at(-1)));
    if (url === '/api/runtime/events') { const event = { id: randomUUID(), scopeKey: payload.scopeKey, sessionId: payload.sessionId ?? null, status: 'pending' }; acceptedEvents.set(event.id, event); return { event, inserted: true }; }
    return {};
  };
  const code = (await source('public/runtime.js')).replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
  const createConsole = runInNewContext(code + '\ncreateRuntimeConsole;', {
    ...runtimeModel, document, window: { addEventListener() {} }, crypto: { randomUUID }, URLSearchParams,
    setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {},
    createPushControls: () => ({ refresh: async () => {} }),
    FormData: class { constructor(private form: Element) {} *[Symbol.iterator]() { for (const item of this.form.querySelectorAll('input,select,textarea')) if (item.name && !item.disabled && (item.type !== 'checkbox' || item.checked)) yield [item.name, item.value]; } },
  });
  const controller = createConsole({ api, notify: (...args: any[]) => notifications.push(args), ask: (options: any) => ask(options) });
  controller.update({ devices: [{ id: 'd0', name: 'A', projects: [{ id: 'project' }] }, { id: 'd1', name: 'B', projects: [{ id: 'project' }] }] });
  controller.setVisible(true); await controller.refresh(); await settle();
  t.after(() => controller.setVisible(false));
  const $ = (id: string) => { assert.ok(ids.has(id), id); return ids.get(id)!; };
  const key = (value: string) => { const item = body.querySelectorAll('[data-runtime-key]').find(element => element.dataset.runtimeKey === value); assert.ok(item, value); return item; };
  return { $, key, state, a, b, aSession, bSession, controller, calls, handlers, notifications, setAsk: (handler: typeof ask) => { ask = handler; } };
}

test('session detail facts always show a model row with the reported value or 尚未上报', async t => {
  const h = await runtimeHarness(t), session = h.state.sessions[0];
  Object.assign(session, { harness: 'claude', vendorSessionId: 'claude-session', worktreePath: 'E:/repo/worktree', branchName: 'homeagent/run', turnCount: 2 });
  const cases = [
    ['reported', { model: 'claude/opus-4.5' }, 'claude/opus-4.5'],
    ['absent', {}, '尚未上报'],
    ['empty', { model: '' }, '尚未上报'],
    ['null', { model: null }, '尚未上报'],
    ['non-string', { model: true }, '尚未上报'],
  ] as const;
  for (const [label, fields, expectedModel] of cases) {
    h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => ({ ...session, ...fields }));
    await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
    assert.equal(h.$('runtimeSessionPanel').hidden, false, label);
    const lists = h.$('runtimeSessionMessages').querySelectorAll('dl');
    assert.equal(lists.length, 1, label);
    const facts = lists[0]!.querySelectorAll('dt,dd').map(item => [item.tagName, item.textContent]);
    assert.deepEqual(facts, [
      ['dt', '本地引擎'], ['dd', 'Claude Code'], ['dt', '模型'], ['dd', expectedModel],
      ['dt', 'Runner 会话 ID'], ['dd', 'claude-session'], ['dt', '工作树 / 目录'], ['dd', 'E:/repo/worktree'],
      ['dt', '分支'], ['dd', 'homeagent/run'], ['dt', '累计轮数'], ['dd', '2'],
    ], label);
  }
});

test('session option labels include a reported model and refresh when only the model changes', async t => {
  const h = await runtimeHarness(t), session = h.state.sessions[0];
  const caption = () => {
    const option = h.$('runtimeEventSession').options.find(item => item.value === h.aSession);
    assert.ok(option);
    return option.textContent;
  };
  assert.equal(caption(), `${h.aSession} · Codex · 空闲`);
  for (const model of ['openai/gpt-5.4', 'openai/gpt-5.4-mini']) {
    session.model = model; await h.controller.refresh(); await settle();
    assert.equal(caption(), `${h.aSession} · Codex · ${model} · 空闲`);
  }
  for (const model of ['', null, undefined]) {
    session.model = model; await h.controller.refresh(); await settle();
    assert.equal(caption(), `${h.aSession} · Codex · 空闲`, `model: ${String(model)}`);
  }
  delete session.model; await h.controller.refresh(); await settle();
  assert.equal(caption(), `${h.aSession} · Codex · 空闲`);
});

test('late session reads and scope saves cannot change the project selected while they were pending', async t => {
  const h = await runtimeHarness(t), reading = deferred(), saving = deferred();
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => reading.promise);
  await h.key(`timeline:session:${h.aSession}`).emit('click');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change');
  reading.resolve(h.state.sessions[0]); await settle();
  assert.equal(h.$('runtimeScope').value, h.b); assert.equal(h.$('runtimeSessionPanel').hidden, true);

  const form = h.$('runtimeScopeForm');
  form.elements.namedItem('scopeKey')!.value = h.a; form.elements.namedItem('deviceId')!.value = 'd0'; form.elements.namedItem('projectId')!.value = 'project';
  h.handlers.set('/api/runtime/scopes', () => saving.promise);
  const save = form.emit('submit');
  h.$('runtimeScope').value = h.a; await h.$('runtimeScope').emit('change');
  h.$('runtimeScope').value = h.b; await h.$('runtimeScope').emit('change');
  saving.resolve({}); await save;
  assert.equal(h.$('runtimeScope').value, h.b, 'an old save must not reselect its scope');
});

test('new session inspection overrides stale approval status and replies retain the selected engine', async t => {
  const h = await runtimeHarness(t), session = h.state.sessions[0];
  session.status = 'waiting_approval'; await h.controller.refresh();
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => ({ ...session, status: 'idle', updatedAt: 30 }));
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, false);
  const reads = h.calls.filter(call => call.url === `/api/runtime/sessions/${h.aSession}`).length;
  await h.controller.refresh(); await settle();
  assert.equal(h.calls.filter(call => call.url === `/api/runtime/sessions/${h.aSession}`).length, reads, 'an older poll must not reload a newer inspected pointer');
  await h.$('runtimeSessionReply').emit('click');
  assert.equal(h.$('runtimeEventSubmit').disabled, false);
  h.$('runtimeEventHarness').value = 'claude'; h.$('runtimeEventText').value = 'Continue in Claude';
  await h.$('runtimeEventForm').emit('submit');
  const posted = h.calls.find(call => call.url === '/api/runtime/events');
  assert.equal(posted.payload.sessionId, h.aSession); assert.equal(posted.payload.harness, 'claude');

  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => ({ ...session, status: 'waiting_approval', updatedAt: 40 }));
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, true); assert.equal(h.$('runtimeEventSubmit').disabled, true);
});

test('queue acceptance releases the composer before a poll finishes and follows the assigned session', { timeout: 2000 }, async t => {
  const h = await runtimeHarness(t), poll = deferred(), eventId = randomUUID(), sessionId = randomUUID();
  h.handlers.set('/api/runtime/events', () => ({ event: { id: eventId, scopeKey: h.a, sessionId: null, status: 'pending' }, inserted: true }));
  h.handlers.set('/api/runtime/state', () => poll.promise);
  h.$('runtimeEventText').value = 'A queued run';
  await h.$('runtimeEventForm').emit('submit');
  assert.equal(h.$('runtimeEventText').disabled, false); assert.equal(h.$('runtimeScope').disabled, false);
  assert.match(h.$('runtimeEventStatus').textContent, new RegExp(eventId));
  assert.equal(h.$('runtimeEventSession').value, `queued:${eventId}`); assert.equal(h.$('runtimeEventSubmit').disabled, true);
  h.state.events.push({ id: eventId, scopeKey: h.a, sessionId, status: 'running', createdAt: 100 });
  h.state.sessions.push({ id: sessionId, scopeKey: h.a, harness: 'codex', status: 'running', updatedAt: 100 });
  poll.resolve(structuredClone(h.state)); await settle();
  assert.equal(h.$('runtimeEventSession').value, sessionId); assert.equal(h.$('runtimeEventSubmit').disabled, false);
});

test('late event acceptance keeps the newly selected project and its draft intact', async t => {
  const h = await runtimeHarness(t), accepted = deferred(), eventId = randomUUID();
  h.handlers.set('/api/runtime/events', () => accepted.promise);
  h.$('runtimeEventText').value = 'A instruction'; const posting = h.$('runtimeEventForm').emit('submit');
  h.$('runtimeTimelineFilter').value = 'all'; await h.$('runtimeTimelineFilter').emit('change');
  await h.key(`scope:${h.b}`).emit('click'); h.$('runtimeEventText').value = 'B draft';
  accepted.resolve({ event: { id: eventId, scopeKey: h.a, status: 'pending', sessionId: null }, inserted: true }); await posting; await settle();
  assert.equal(h.$('runtimeScope').value, h.b); assert.equal(h.$('runtimeEventText').value, 'B draft');
  assert.equal(h.$('runtimeEventSession').value, ''); assert.equal(h.$('runtimeEventStatus').textContent, '');
  assert.ok(h.notifications.some(args => args[0].includes(h.a) && args[0].includes(eventId)));
});

test('network retries reuse the same delivery ID and do not label an already completed event as queued', async t => {
  const h = await runtimeHarness(t), eventId = randomUUID(); let attempts = 0;
  h.handlers.set('/api/runtime/events', () => { if (!attempts++) throw new Error('Connection lost'); return { event: { id: eventId, scopeKey: h.a, status: 'done', sessionId: h.aSession }, inserted: false }; });
  h.$('runtimeEventText').value = 'One delivery'; await h.$('runtimeEventForm').emit('submit');
  assert.match(h.$('runtimeEventStatus').textContent, /Connection lost/); assert.equal(h.$('runtimeEventText').value, 'One delivery');
  await h.$('runtimeEventForm').emit('submit');
  const deliveries = h.calls.filter(call => call.url === '/api/runtime/events');
  assert.equal(deliveries.length, 2); assert.equal(deliveries[0].payload.dedupeKey, deliveries[1].payload.dedupeKey);
  assert.match(h.$('runtimeEventStatus').textContent, /无需重复提交.*已完成/); assert.doesNotMatch(h.$('runtimeEventStatus').textContent, /排队/);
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

test('a failed session read leaves continuation disabled and keeps the server error visible', async t => {
  const h = await runtimeHarness(t);
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => { throw new Error('Session no longer exists'); });
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.match(h.$('runtimeSessionMeta').textContent, /Session no longer exists/);
  assert.equal(h.$('runtimeSessionReply').disabled, true);
  await h.$('runtimeSessionReply').emit('click');
  assert.equal(h.$('runtimeEventSession').value, '');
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
  await h.controller.refresh();
  const card = h.$('runtimeApprovals').textContent;
  for (const text of ['git push origin HEAD', 'E:/worktree', '单次命令摘要', '+<literal>', 'TTL']) assert.ok(card.includes(text), text);
  h.handlers.set(`/api/runtime/approvals/${id}/resolve`, () => deciding.promise);
  await h.key(`approval:${id}:approved`).emit('click'); await h.key(`approval:${id}:approved`).emit('click');
  assert.equal(h.calls.filter(call => call.url.endsWith(`/${id}/resolve`)).length, 1);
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
  h.$('runtimeTimelineFilter').value = 'all'; await h.$('runtimeTimelineFilter').emit('change'); await h.key(`scope:${h.b}`).emit('click');
  prompt.value = 'B timer draft'; creating.resolve({}); await posting; await settle();
  assert.equal(h.$('runtimeScope').value, h.b); assert.equal(prompt.value, 'B timer draft');
  assert.equal(h.$('runtimeTimerStatus').textContent, ''); assert.ok(h.notifications.some(args => args[0].includes(h.a)));
});

test('approval recovery and engine handoff refresh an inspected pointer even within the same millisecond', async t => {
  const h = await runtimeHarness(t), session = h.state.sessions[0];
  session.status = 'waiting_approval'; session.vendorSessionId = 'codex-before-approval';
  await h.controller.refresh(); await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, true);
  Object.assign(session, { status: 'idle', harness: 'claude', vendorSessionId: 'claude-after-approval' });
  await h.controller.refresh(); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, false);
  assert.ok(h.$('runtimeSessionMessages').textContent.includes('claude-after-approval'));
  await h.$('runtimeSessionReply').emit('click');
  assert.equal(h.$('runtimeEventSession').value, h.aSession);
  assert.equal(h.$('runtimeEventSubmit').disabled, false);
});

test('a poll started before session inspection cannot restore an older approval pointer with the same timestamp', async t => {
  const h = await runtimeHarness(t), polling = deferred(), stale = structuredClone(h.state);
  stale.sessions[0].status = 'waiting_approval';
  h.handlers.set('/api/runtime/state', () => polling.promise);
  const poll = h.controller.refresh();
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => ({ ...h.state.sessions[0], status: 'idle', harness: 'claude', vendorSessionId: 'new-pointer' }));
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  polling.resolve(stale); await poll; await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, false);
  assert.ok(h.$('runtimeSessionMessages').textContent.includes('new-pointer'));
});

test('a session read started before a newer poll cannot replace the recovered engine pointer', async t => {
  const h = await runtimeHarness(t), reading = deferred(), old = structuredClone(h.state.sessions[0]);
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => reading.promise);
  await h.key(`timeline:session:${h.aSession}`).emit('click');
  Object.assign(h.state.sessions[0], { harness: 'claude', vendorSessionId: 'newer-claude-pointer' });
  await h.controller.refresh();
  reading.resolve(old); await settle();
  assert.ok(h.$('runtimeSessionMessages').textContent.includes('newer-claude-pointer'));
});

test('an engine handoff pointer without a native ID cannot inherit the previous engine session ID', async t => {
  const h = await runtimeHarness(t), session = h.state.sessions[0];
  session.vendorSessionId = 'old-codex-thread'; await h.controller.refresh();
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => ({ id: h.aSession, scopeKey: h.a, status: 'running', harness: 'claude', updatedAt: 30 }));
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.ok(h.$('runtimeSessionMessages').textContent.includes('Claude Code'));
  assert.equal(h.$('runtimeSessionMessages').textContent.includes('old-codex-thread'), false);
});

test('a failed state read has an explicit retry that preserves drafts and restores write controls', async t => {
  const h = await runtimeHarness(t);
  h.$('runtimeEventText').value = 'Keep this event draft';
  h.$('runtimeMemoryContent').value = 'Keep this memory draft'; await h.$('runtimeMemoryContent').emit('input');
  h.handlers.set('/api/runtime/state', () => { throw Object.assign(new Error('Authorization no longer valid'), { status: 401 }); });
  await assert.rejects(h.controller.refresh());
  assert.equal(h.$('runtimeEventSubmit').disabled, true);
  assert.equal(h.$('runtimeMemorySave').disabled, true);
  assert.equal(h.$('runtimeRetry').hidden, false);
  assert.match(h.$('runtimeError').textContent, /Authorization no longer valid/);
  h.handlers.delete('/api/runtime/state');
  await h.$('runtimeRetry').emit('click'); await settle();
  assert.equal(h.$('runtimeError').hidden, true); assert.equal(h.$('runtimeRetry').hidden, true);
  assert.equal(h.$('runtimeEventSubmit').disabled, false); assert.equal(h.$('runtimeMemorySave').disabled, false);
  assert.equal(h.$('runtimeEventText').value, 'Keep this event draft');
  assert.equal(h.$('runtimeMemoryContent').value, 'Keep this memory draft');
});

test('session read failures can be retried from the detail panel without losing the composer draft', async t => {
  const h = await runtimeHarness(t);
  h.$('runtimeEventText').value = 'Continue after retry';
  h.handlers.set(`/api/runtime/sessions/${h.aSession}`, () => { throw new Error('Temporary pointer read failure'); });
  await h.key(`timeline:session:${h.aSession}`).emit('click'); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, true);
  assert.equal(h.$('runtimeSessionReload').disabled, false);
  h.handlers.delete(`/api/runtime/sessions/${h.aSession}`);
  await h.$('runtimeSessionReload').emit('click'); await settle();
  assert.equal(h.$('runtimeSessionReply').disabled, false);
  assert.equal(h.$('runtimeEventText').value, 'Continue after retry');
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

test('exact event lookup recovers a queued session after it leaves the bounded timelines', async t => {
  const h = await runtimeHarness(t), eventId = randomUUID(), sessionId = randomUUID();
  h.handlers.set('/api/runtime/events', () => ({ event: { id: eventId, scopeKey: h.a, sessionId: null, status: 'pending' }, inserted: true }));
  const url = `/api/runtime/events/${eventId}?${new URLSearchParams({ scopeKey: h.a })}`;
  h.handlers.set(url, () => ({ event: { id: eventId, scopeKey: h.a, sessionId, status: 'running', createdAt: 100 } }));
  h.$('runtimeEventText').value = 'Recover this queued conversation';
  await h.$('runtimeEventForm').emit('submit'); await settle();
  assert.ok(h.calls.some(call => call.url === url));
  assert.equal(h.$('runtimeEventSession').value, sessionId);
  assert.equal(h.$('runtimeEventSubmit').disabled, false);
  h.$('runtimeEventText').value = 'Continue in Claude'; h.$('runtimeEventHarness').value = 'claude';
  await h.$('runtimeEventForm').emit('submit'); await settle();
  const follow = h.calls.filter(call => call.url === '/api/runtime/events').at(-1);
  assert.equal(follow.payload.sessionId, sessionId); assert.equal(follow.payload.harness, 'claude');
});

test('scoped queue recovery ignores a matching event ID returned for another project', async t => {
  const h = await runtimeHarness(t), eventId = randomUUID();
  h.handlers.set('/api/runtime/events', () => ({ event: { id: eventId, scopeKey: h.a, sessionId: null, status: 'pending' }, inserted: true }));
  h.handlers.set(`/api/runtime/events/${eventId}?${new URLSearchParams({ scopeKey: h.a })}`, () => ({ event: { id: eventId, scopeKey: h.b, sessionId: h.bSession, status: 'running' } }));
  h.$('runtimeEventText').value = 'Stay in this project';
  await h.$('runtimeEventForm').emit('submit'); await settle();
  assert.equal(h.$('runtimeEventSession').value, `queued:${eventId}`);
  assert.equal(h.$('runtimeEventSubmit').disabled, true);
});
