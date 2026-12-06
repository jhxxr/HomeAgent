import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentSessionGroups, agentSessionTitle, agentScopeEvents, agentOptimisticTurns, agentThreadTurns,
} from '../public/runtime-model.js';

const scopeKey = 'runner:homeagent';
const session = { id: 'session-one', scopeKey, status: 'idle', updatedAt: 100 };
const event = (fields: Record<string, unknown> = {}) => ({
  id: 'event-one', scopeKey, sessionId: session.id, createdAt: 10, status: 'done', payload: { text: '检查测试' }, ...fields,
});
const outcome = (fields: Record<string, unknown> = {}) => ({
  id: 'outcome-one', scopeKey, sessionId: session.id, createdAt: 20, kind: 'outcome', dedupeKey: 'outcome:event-one',
  payload: { text: '测试通过', diffStat: '1 file changed', harness: 'codex' }, ...fields,
});
const approval = (fields: Record<string, unknown> = {}) => ({
  id: 'approval-one', scopeKey, sessionId: session.id, state: 'pending', createdAt: 15,
  toolName: 'Bash', toolArgs: { command: 'git push' }, ...fields,
});

test('agent session titles prefer a trimmed first summary line capped at 60 code points', () => {
  assert.equal(agentSessionTitle({ ...session, lastSummary: '\n  总结第一行  \r\n忽略第二行' }, [event()]), '总结第一行');
  assert.equal(agentSessionTitle({ ...session, lastSummary: '中'.repeat(80) }), '中'.repeat(60));
  assert.equal(Array.from(agentSessionTitle({ ...session, lastSummary: '😀'.repeat(80) })).length, 60);
  assert.equal(agentSessionTitle({ ...session, lastSummary: '  \n  ' }, [event()]), '检查测试');
});

test('agent session title fallbacks use the first exact-session prompt, engine/date, then short ID', () => {
  const events = [
    event({ id: 'later', createdAt: 30, payload: { text: '后来的指令' } }),
    event({ id: 'other', sessionId: 'other-session', createdAt: 1, payload: { text: '其他会话' } }),
    event({ id: 'other-scope', scopeKey: 'other:homeagent', createdAt: 0, payload: { text: '其他项目' } }),
    event({ id: 'first', createdAt: 5, payload: { prompt: '  第一条指令\n其余内容' } }),
  ];
  assert.equal(agentSessionTitle(session, events), '第一条指令');
  const updatedAt = new Date(2027, 4, 10, 12).getTime();
  assert.equal(agentSessionTitle({ ...session, harness: 'claude', updatedAt }), `Claude Code · ${new Date(updatedAt).toLocaleDateString('zh-CN')}`);
  assert.equal(agentSessionTitle({ ...session, id: 'abcdefgh-remaining', harness: 'pi', updatedAt: NaN }), '会话 abcdefgh');
  assert.equal(agentSessionTitle({ ...session, updatedAt }), `尚未上报 · ${new Date(updatedAt).toLocaleDateString('zh-CN')}`);
  assert.equal(agentSessionTitle({ id: session.id, scopeKey }), '会话 session-');
  assert.equal(agentSessionTitle(undefined), '会话');
});

test('session rail groups running and approval-waiting sessions before today and earlier, with stable newest-first ordering', () => {
  const now = new Date(2027, 4, 10, 12).getTime(), midnight = new Date(2027, 4, 10).getTime();
  const sessions = [
    { ...session, id: 'old', updatedAt: midnight - 1 },
    { ...session, id: 'today-old', updatedAt: midnight },
    { ...session, id: 'waiting', updatedAt: midnight - 100, status: 'waiting_approval' },
    { ...session, id: 'running', updatedAt: now, status: 'running' },
    { ...session, id: 'today-new', updatedAt: now - 1 },
    { ...session, id: 'today-tie', updatedAt: now - 1 },
  ];
  const before = structuredClone(sessions);
  assert.deepEqual(agentSessionGroups(sessions, [], '', now).map(group => [group.label, group.sessions.map(item => item.id)]), [
    ['运行中', ['running', 'waiting']], ['今天', ['today-new', 'today-tie', 'today-old']], ['更早', ['old']],
  ]);
  assert.deepEqual(sessions, before, 'grouping must not mutate the snapshot');
  assert.deepEqual(agentSessionGroups([], [], '', now), []);
});

test('rail search is case insensitive across title, ID, exact scope key, scope label and full summary', () => {
  const sessions = [
    { ...session, id: 'ABC-123', scopeLabel: 'Desktop / HomeAgent', lastSummary: '修复入口\nHidden Finding' },
    { ...session, id: 'other', scopeKey: 'server:tools', lastSummary: '另一个任务' },
  ];
  for (const query of ['abc-123', ' RUNNER:HOMEAGENT ', 'desktop', 'homeagent', '修复入口', 'hidden finding']) {
    assert.deepEqual(agentSessionGroups(sessions, [], query).flatMap(group => group.sessions.map(item => item.id)), ['ABC-123'], query);
  }
  assert.deepEqual(agentSessionGroups(sessions, [], 'not found'), []);
  assert.deepEqual(agentSessionGroups([{ ...session, lastSummary: '' }], [event()], '检查测试').flatMap(group => group.sessions.map(item => item.id)), [session.id]);
});

test('scope event selection is exact, chronological, stable and non-mutating', () => {
  const events = [event({ id: 'new', createdAt: 30 }), event({ id: 'other', scopeKey: 'runner:homeagent-copy', createdAt: 1 }), event({ id: 'old', createdAt: 10 })];
  assert.deepEqual(agentScopeEvents(events, scopeKey).map(item => item.id), ['old', 'new']);
  assert.deepEqual(agentScopeEvents(events).map(item => item.id), ['other', 'old', 'new']);
  assert.deepEqual(events.map(item => item.id), ['new', 'other', 'old']);
  assert.deepEqual(agentScopeEvents(undefined, scopeKey), []);
});

test('thread reconstruction maps only exact event outcome dedupe keys and retains response metadata', () => {
  const turns = agentThreadTurns({ session, events: [event()], outbox: [
    outcome({ id: 'unrelated', dedupeKey: 'outcome:other-event', payload: { text: '其他回复' } }),
    outcome({ id: 'cross-scope', scopeKey: 'other:homeagent', payload: { text: '其他项目' } }),
    outcome({ id: 'empty', payload: { text: '' } }), outcome(),
  ] });
  assert.deepEqual(turns.map(turn => [turn.role, turn.text]), [['user', '检查测试'], ['assistant', '测试通过']]);
  const assistant = turns[1]!;
  assert.equal(assistant.eventId, 'event-one'); assert.equal(assistant.diffStat, '1 file changed'); assert.equal(assistant.harness, 'codex');
});

test('events and their replies are reconstructed oldest first without crossing selected sessions', () => {
  const turns = agentThreadTurns({ session, events: [
    event({ id: 'second', createdAt: 40, payload: { message: '继续' } }),
    event({ id: 'other', sessionId: 'other-session', createdAt: 5 }), event(),
  ], outbox: [outcome({ id: 'second-answer', createdAt: 50, dedupeKey: 'outcome:second', payload: { text: '继续完成' } }), outcome()] });
  assert.deepEqual(turns.map(turn => turn.text), ['检查测试', '测试通过', '继续', '继续完成']);
  assert.equal(turns[0]!.status, 'done');
});

test('an outcome stays immediately after its own prompt even when a follow-up was queued before completion', () => {
  const turns = agentThreadTurns({ session, events: [
    event({ id: 'follow-up', createdAt: 15, payload: { text: '下一项' } }), event(),
  ], outbox: [outcome({ createdAt: 30 }), outcome({ id: 'follow-up-answer', createdAt: 40, dedupeKey: 'outcome:follow-up', payload: { text: '下一项完成' } })] });
  assert.deepEqual(turns.map(turn => turn.text), ['检查测试', '测试通过', '下一项', '下一项完成']);
});

test('failed events add a separate literal error turn while non-failed events do not', () => {
  const turns = agentThreadTurns({ session, events: [event({ status: 'failed', error: '<process exited>', finishedAt: 25 })], outbox: [outcome()] });
  assert.deepEqual(turns.map(turn => [turn.role, turn.text]), [['user', '检查测试'], ['assistant', '测试通过'], ['error', '<process exited>']]);
  assert.equal(turns[0]!.status, 'failed');
  assert.equal(agentThreadTurns({ session, events: [event({ status: 'done', error: 'stale' })] }).some(turn => turn.role === 'error'), false);
});

test('all persisted approval states interleave by creation time, only for the selected scope and session', () => {
  const approvals = [
    approval({ id: 'after', state: 'executed', createdAt: 25 }), approval(),
    approval({ id: 'before', state: 'expired', createdAt: 5 }),
    approval({ id: 'resolved', state: 'resolved', createdAt: 16 }), approval({ id: 'executing', state: 'executing', createdAt: 17 }),
    approval({ id: 'other', sessionId: 'other-session', createdAt: 11 }),
    approval({ id: 'other-scope', scopeKey: 'other:homeagent', createdAt: 12 }),
    approval({ id: 'unknown-state', state: 'unknown', createdAt: 13 }),
  ];
  const turns = agentThreadTurns({ session, events: [event()], outbox: [outcome()], approvals });
  assert.deepEqual(turns.map(turn => turn.id), ['approval:before', 'event:event-one', 'approval:approval-one', 'approval:resolved', 'approval:executing', 'outcome:outcome-one', 'approval:after']);
  assert.deepEqual(turns.filter(turn => turn.role === 'approval').map(turn => turn.approval.state), ['expired', 'pending', 'resolved', 'executing', 'executed']);
});

test('legacy session messages render first, retaining tools and call IDs as plain data', () => {
  const messages = [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '正在调用工具', toolCalls: [{ id: 'call-one', name: 'read_file', args: { path: '<a.txt>' } }] },
    { role: 'tool', content: '文件内容', toolCallId: 'call-one' },
  ];
  const turns = agentThreadTurns({ session: { ...session, messages }, events: [event()], approvals: [approval({ createdAt: 0 })] });
  assert.deepEqual(turns.slice(0, 3).map(turn => [turn.role, turn.text]), messages.map(message => [message.role, message.content]));
  assert.deepEqual(turns[1]!.toolCalls, messages[1]!.toolCalls); assert.equal(turns[2]!.toolCallId, 'call-one');
  assert.equal(turns[3]!.role, 'approval');
  const explicit = agentThreadTurns({ session: { ...session, messages }, messages: [{ role: 'assistant', content: '显式消息' }] });
  assert.deepEqual(explicit.map(turn => turn.text), ['显式消息']);
});

test('a summary-only empty session gets one assistant fallback and never an invented user turn', () => {
  const summarized = { ...session, harness: 'pi', lastSummary: 'Runner 的最后摘要', lastDiffStat: '2 files changed' };
  const turns = agentThreadTurns({ session: summarized });
  assert.equal(turns.length, 1); assert.equal(turns[0]!.role, 'assistant'); assert.equal(turns[0]!.text, summarized.lastSummary);
  assert.equal(turns[0]!.diffStat, summarized.lastDiffStat); assert.equal(turns[0]!.harness, 'pi');
  assert.deepEqual(agentThreadTurns({ session }), []); assert.deepEqual(agentThreadTurns(), []);
  assert.deepEqual(agentThreadTurns({ events: [event({ sessionId: null, status: 'pending' })] }), [], 'a missing active scope must not leak other projects into a new conversation');
  assert.equal(agentThreadTurns({ session: summarized, events: [event()] }).length, 1, 'lastSummary is only a fallback, not an extra reply to a different event');
});

test('duplicate outcome channels and repeated adjacent legacy assistant text do not duplicate replies or lastSummary', () => {
  const text = '完全相同的回复';
  const turns = agentThreadTurns({ session: { ...session, lastSummary: text }, events: [event()], outbox: [
    outcome({ payload: { text } }), outcome({ id: 'telegram-copy', channel: 'telegram', payload: { text: ` ${text} ` } }), outcome({ id: 'webpush-copy', channel: 'webpush', payload: { text } }),
  ] });
  assert.equal(turns.filter(turn => turn.role === 'assistant').length, 1);
  const legacy = agentThreadTurns({ session, messages: [
    { role: 'assistant', content: text }, { role: 'assistant', content: ` ${text} ` },
    { role: 'user', content: '再次确认' }, { role: 'assistant', content: text },
  ] });
  assert.deepEqual(legacy.map(turn => turn.role), ['assistant', 'user', 'assistant'], 'non-adjacent identical answers may be legitimate');
});

test('unclaimed scope events become queued user turns at the end of the selected conversation', () => {
  const events = [event({ id: 'queued', sessionId: null, status: 'pending', createdAt: 1, payload: { text: '等待接单' } }), event(),
    event({ id: 'claiming', sessionId: null, status: 'running', createdAt: 30 }),
    event({ id: 'other-scope', scopeKey: 'other:homeagent', sessionId: null, status: 'pending' }),
    event({ id: 'finished', sessionId: null, status: 'done' }),
    event({ id: 'failed', sessionId: null, status: 'failed' })];
  const turns = agentThreadTurns({ session, events, outbox: [outcome()] });
  assert.deepEqual(turns.map(turn => turn.id), ['event:event-one', 'outcome:outcome-one', 'event:queued', 'event:claiming']);
  assert.equal(turns[2]!.statusLabel, '排队中 · 等待 Runner 接单'); assert.equal(turns[2]!.pending, true);
  const fresh = agentThreadTurns({ scopeKey, events });
  assert.deepEqual(fresh.map(turn => turn.id), ['event:queued', 'event:claiming']);
});

test('optimistic submissions dedupe by receipt ID or delivery key, never by identical prompt text', () => {
  const pending = event({ id: 'pending', sessionId: null, status: 'pending', dedupeKey: 'observed-delivery' });
  const drafts = [
    { scopeKey, eventId: 'pending', dedupeKey: 'same-receipt', text: '检查测试' },
    { scopeKey, dedupeKey: 'observed-delivery', text: '检查测试' },
    { scopeKey, dedupeKey: 'new-delivery', text: '检查测试', createdAt: 30 },
    { scopeKey, dedupeKey: 'new-delivery', text: '检查测试', createdAt: 30 },
    { scopeKey, dedupeKey: 'new-delivery', eventId: 'newly-accepted', text: '检查测试', createdAt: 30 },
  ];
  const turns = agentOptimisticTurns([pending], drafts);
  assert.deepEqual(turns.map(turn => turn.id), ['event:pending', 'optimistic:new-delivery']);
  assert.equal(turns[1]!.optimistic, true); assert.equal(turns[1]!.statusLabel, '正在提交…');
  assert.deepEqual(agentOptimisticTurns([event({ dedupeKey: 'new-delivery' })], drafts.slice(2)), []);
  const accepted = agentOptimisticTurns([], { scopeKey, dedupeKey: 'accepted', eventId: 'accepted-event', text: '已提交' });
  assert.equal(accepted[0]!.statusLabel, '排队中 · 等待同步');
  assert.deepEqual(agentOptimisticTurns(), []);
});

test('optimistic replies stay attached to their scope and selected conversation', () => {
  const optimistic = [
    { scopeKey, sessionId: session.id, dedupeKey: 'reply', text: '本会话回复' },
    { scopeKey, sessionId: 'other-session', dedupeKey: 'other-reply', text: '其他会话回复' },
    { scopeKey: 'other:homeagent', dedupeKey: 'other-scope', text: '其他项目' },
    { scopeKey, dedupeKey: 'new-task', text: '新任务' },
  ];
  assert.deepEqual(agentThreadTurns({ session, optimistic }).map(turn => turn.text), ['本会话回复', '新任务']);
  assert.deepEqual(agentThreadTurns({ scopeKey, optimistic }).map(turn => turn.text), ['新任务']);
  assert.deepEqual(agentThreadTurns({ session, optimistic, events: [event({ dedupeKey: 'reply' })] }).map(turn => turn.id), ['event:event-one', 'optimistic:new-task']);
});

test('all agent helpers return serializable plain data and preserve hostile text without generating markup', () => {
  const literal = '<img src=x onerror=alert(1)> & </script>', snapshot = {
    session: { ...session, lastSummary: literal }, events: [event({ payload: { text: literal } })],
    outbox: [outcome({ payload: { text: literal } })], approvals: [approval({ toolArgs: { command: literal } })],
  };
  const before = structuredClone(snapshot);
  const outputs = [
    agentSessionTitle(snapshot.session, snapshot.events), agentSessionGroups([snapshot.session], snapshot.events),
    agentScopeEvents(snapshot.events, scopeKey), agentOptimisticTurns([], [{ scopeKey, dedupeKey: 'literal', text: literal }]), agentThreadTurns(snapshot),
  ];
  const plain = (value: unknown) => {
    if (value == null || typeof value !== 'object') { assert.notEqual(typeof value, 'function'); return; }
    assert.ok(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype);
    for (const child of Object.values(value)) plain(child);
  };
  outputs.forEach(plain);
  assert.deepEqual(JSON.parse(JSON.stringify(outputs)), outputs);
  assert.equal(agentThreadTurns(snapshot).find(turn => turn.role === 'user')!.text, literal);
  assert.equal(agentThreadTurns(snapshot).find(turn => turn.role === 'assistant')!.text, literal);
  assert.doesNotMatch(JSON.stringify(outputs), /<article|<div|<button|<pre|&lt;img/);
  assert.deepEqual(snapshot, before, 'reconstruction must not mutate any persisted state');
});
