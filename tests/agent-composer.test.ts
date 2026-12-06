import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accessLabel, agentOptimisticTurns, agentThreadTurns, composerChoices, eventInput,
  filterComposerModels, runtimeErrorMessage, safeComposerPreference, sessionFacts,
} from '../public/runtime-model.js';

const scopeKey = 'runner:homeagent', sessionId = '427c438c-baf4-48bc-8a61-27722b0fed71';
const base = { scopeKey, text: '  检查测试  ' };
const models = [
  { harness: 'claude', id: 'default', label: 'CLI 默认', thinking: [] },
  { harness: 'claude', id: 'sonnet', label: 'Sonnet' },
  { harness: 'claude', id: 'shared-id' },
  { harness: 'codex', id: 'default', label: 'CLI 默认', thinking: [] },
  { harness: 'pi', id: 'share/model', label: 'Pi 模型', thinking: ['high', 'unknown', 'off'] },
  { harness: 'pi', id: 'share/no-thinking', thinking: [] },
  { harness: 'pi', id: 'shared-id' },
];
const scopeEngines = [
  { scopeKey, defaultHarness: 'pi', harnesses: ['claude', 'codex', 'pi'], models, nativeFull: ['claude', 'pi'] },
  { scopeKey: 'other:homeagent', defaultHarness: 'codex', harnesses: ['codex'], models: [{ harness: 'codex', id: 'default' }], nativeFull: [], nativeFullReason: 'Runner 未启用本机完全访问' },
];
const scoped = { scopeKey, scopeEngines, scopeAccess: ['readonly', 'worktree', 'full', 'native_full'] };
const modelIds = (choices: ReturnType<typeof composerChoices>) => choices.models.options.map(option => option.id);
const thinkingLevels = (choices: ReturnType<typeof composerChoices>) => choices.thinking.options.map(([level]) => level);

test('v2 full remains project-directory approval mode and retains its isolation override for replies', () => {
  const settings = { harness: 'pi', model: 'provider/model.v2:@alt', thinking: 'high', access: 'full', isolatedWorktree: true };
  const expected = { scopeKey, text: '检查测试', harness: 'pi', isolatedWorktree: false, model: settings.model, thinking: 'high', access: 'full' };
  assert.deepEqual(eventInput({ ...base, ...settings }), expected);
  assert.deepEqual(eventInput({ ...base, ...settings, sessionId }), { ...expected, sessionId });
  assert.equal(accessLabel('full'), '项目目录（审批）');
  assert.equal(accessLabel('worktree'), '审批模式');
  assert.equal(accessLabel('native_full'), '完全访问');
});

test('workspace defaults to isolated and remains independent of readonly or approval permission', () => {
  assert.deepEqual(eventInput(base), { scopeKey, text: '检查测试', isolatedWorktree: true });
  assert.deepEqual(eventInput({ ...base, model: 'default', thinking: '', access: 'worktree', isolatedWorktree: false }), { scopeKey, text: '检查测试', isolatedWorktree: false });
  for (const access of ['readonly', 'worktree']) for (const isolatedWorktree of [true, false]) {
    const settings = access === 'worktree' ? {} : { access };
    assert.deepEqual(eventInput({ ...base, access, isolatedWorktree }), { scopeKey, text: '检查测试', isolatedWorktree, ...settings });
    assert.deepEqual(eventInput({ ...base, access, isolatedWorktree, sessionId }), { scopeKey, text: '检查测试', sessionId, ...settings });
  }
  assert.deepEqual(eventInput({ ...base, access: 'readonly', sessionId, thinking: 'off' }), { scopeKey, text: '检查测试', sessionId, thinking: 'off', access: 'readonly' });
});

test('native input requires an explicit supported engine, preserves new workspace, and never moves a reply', () => {
  assert.throws(() => eventInput({ ...base, access: 'native_full' }), /引擎/);
  for (const harness of ['claude', 'codex', 'pi']) for (const isolatedWorktree of [true, false]) {
    const settings = { harness, access: 'native_full' };
    assert.deepEqual(eventInput({ ...base, ...settings, isolatedWorktree }), { scopeKey, text: '检查测试', ...settings, isolatedWorktree });
    assert.deepEqual(eventInput({ ...base, ...settings, isolatedWorktree, sessionId }), { scopeKey, text: '检查测试', ...settings, sessionId });
  }
  assert.equal(eventInput({ ...base, harness: 'pi', access: 'native_full' }).isolatedWorktree, true);
});

test('event input rejects malformed model IDs, thinking levels and modes', () => {
  assert.equal(eventInput({ ...base, model: 'm'.repeat(128) }).model, 'm'.repeat(128));
  for (const model of ['two words', 'model\0', 'model\n', 'model\t', '<script>', '模型', 'm'.repeat(129), 42, null]) assert.throws(() => eventInput({ ...base, model }), /模型 ID/, String(model));
  for (const thinking of ['turbo', 'High', 'medium ', 'constructor', ['high'], null]) assert.throws(() => eventInput({ ...base, thinking }), /思考等级/, String(thinking));
  for (const access of ['', 'write', 'FULL', 'full\n', 'native', ['readonly'], null]) assert.throws(() => eventInput({ ...base, access }), /访问模式/, String(access));
});

test('explicit engine overrides a continued engine and continuation catalogs match the exact scope', () => {
  const sessions = [{ id: 'other', scopeKey, harness: 'codex' }, { id: sessionId, scopeKey, harness: 'pi' }];
  const preference = { model: 'share/model' };
  const inherited = composerChoices({ ...scoped, harness: '', sessionId, sessions, preference });
  assert.equal(inherited.models.grouped, false);
  assert.deepEqual(modelIds(inherited), ['share/model', 'share/no-thinking', 'shared-id']);
  assert.equal(inherited.models.selected?.id, preference.model);
  assert.equal(inherited.engine.effective, 'pi');
  const explicit = composerChoices({ ...scoped, harness: 'claude', sessionId, sessions, preference });
  assert.deepEqual(modelIds(explicit), ['sonnet', 'shared-id']);
  assert.equal(explicit.models.selected, null);
  assert.equal(explicit.engine.effective, 'claude');
  const wrongScope = composerChoices({ ...scoped, sessionId, sessions: [{ id: sessionId, scopeKey: 'wrong:project', harness: 'claude' }] });
  assert.equal(wrongScope.models.grouped, true);
  assert.equal(wrongScope.engine.effective, 'pi', 'an out-of-scope session cannot supply the engine');
});

test('grouped choices disambiguate identical IDs across engines and never mutate inputs', () => {
  const input = { ...scoped, harness: '', preference: { harness: 'pi', model: 'shared-id' } };
  const before = structuredClone(input), choices = composerChoices(input);
  assert.deepEqual(input, before);
  assert.equal(choices.models.grouped, true);
  assert.deepEqual(choices.models.options.map(({ harness, id }) => `${harness}:${id}`), models.filter(model => model.id !== 'default').map(({ harness, id }) => `${harness}:${id}`));
  assert.equal(choices.models.options.find(option => option.id === 'sonnet')?.label, 'Sonnet');
  assert.equal(choices.models.options.find(option => option.id === 'share/no-thinking')?.label, 'share/no-thinking');
  const [claude, pi] = choices.models.options.filter(option => option.id === 'shared-id');
  assert.ok(claude && pi); assert.notEqual(claude.value, pi.value);
  assert.equal(choices.models.selected?.value, pi.value);
  assert.equal(composerChoices({ ...scoped, preference: { model: 'shared-id' } }).models.selected, null, 'an ambiguous ID cannot select an arbitrary engine');
  assert.equal(composerChoices({ ...scoped, harness: 'pi', preference: { model: pi.value } }).models.selected?.id, 'shared-id');
});

test('scoped catalogs ignore global models and other Runners, including a missing or incomplete scoped report', () => {
  const globalModels = [{ harness: 'pi', id: 'stale/model' }];
  const exact = composerChoices({ ...scoped, models: globalModels });
  assert.ok(modelIds(exact).includes('share/model')); assert.equal(modelIds(exact).includes('stale/model'), false);
  const other = composerChoices({ ...scoped, scopeKey: 'other:homeagent', models: globalModels });
  assert.deepEqual(modelIds(other), []); assert.equal(other.engine.effective, 'codex');
  assert.equal(other.access.nativeReason, 'Runner 未启用本机完全访问');
  for (const scopeEngines of [undefined, null, [], [{ scopeKey, defaultHarness: 'pi', nativeFull: [] }]]) {
    const choices = composerChoices({ scopeKey, scopeEngines, models: globalModels });
    assert.deepEqual(modelIds(choices), []); assert.equal(choices.models.currentLabel, 'CLI 默认');
    assert.equal(choices.access.allowed.includes('native_full'), false);
  }
  assert.deepEqual(modelIds(composerChoices({ models: globalModels })), ['stale/model'], 'a direct legacy helper call without scope context remains supported');
});

test('catalog validation drops unsupported overrides, duplicate models, unknown engines and invalid IDs', () => {
  const entries = [...models, models[4], { harness: 'codex', id: 'invented-override' }, { harness: 'other', id: 'model' },
    { harness: ['pi'], id: 'coerced-engine' }, { harness: 'pi', id: '<script>' }, { harness: 'pi', id: 5 }, null];
  assert.deepEqual(modelIds(composerChoices({ models: entries })), modelIds(composerChoices({ models })));
  const choices = composerChoices({ scopeKey, scopeEngines: [{ scopeKey, models, harnesses: ['pi'], defaultHarness: 'pi', nativeFull: ['claude'] }], scopeAccess: scoped.scopeAccess, harness: 'claude' });
  assert.deepEqual(modelIds(choices), []); assert.equal(choices.engine.available, false);
  assert.equal(choices.access.allowed.includes('native_full'), false);
});

test('effective engine resolves explicit, selected model, continued session, then advertised default', () => {
  const sessions = [{ id: sessionId, scopeKey, harness: 'claude' }];
  assert.equal(composerChoices({ ...scoped }).engine.effective, 'pi');
  assert.equal(composerChoices({ ...scoped, preference: { model: 'sonnet' } }).engine.effective, 'claude');
  assert.equal(composerChoices({ ...scoped, sessionId, sessions }).engine.effective, 'claude');
  assert.equal(composerChoices({ ...scoped, sessionId, sessions, harness: 'codex', preference: { model: 'share/model' } }).engine.effective, 'codex');
  for (const defaultHarness of ['unknown', '', ['pi'], null]) {
    const choices = composerChoices({ ...scoped, scopeEngines: [{ ...scopeEngines[0], defaultHarness }] });
    assert.equal(choices.engine.effective, ''); assert.equal(choices.access.allowed.includes('native_full'), false);
  }
  const unknownSession = composerChoices({ ...scoped, sessionId, sessions: [{ id: sessionId, scopeKey, harness: 'unknown' }] });
  assert.equal(unknownSession.engine.effective, ''); assert.equal(unknownSession.access.allowed.includes('native_full'), false);
});

test('launcher uses the current session model when no explicit override is selected', () => {
  const sessions = [{ id: sessionId, scopeKey, harness: 'pi', model: 'actual/current-model' }];
  const choices = composerChoices({ ...scoped, sessionId, sessions });
  assert.equal(choices.models.selected, null);
  assert.equal(choices.models.currentLabel, '沿用会话 · actual/current-model');
  assert.equal(choices.models.options.some(model => model.id === 'actual/current-model'), false, 'current metadata cannot invent a selectable catalog entry');
  const switched = composerChoices({ ...scoped, sessionId, sessions, harness: 'claude' });
  assert.equal(switched.models.currentLabel, 'CLI 默认');
  assert.equal(composerChoices({ ...scoped, sessionId, sessions, preference: { model: 'share/model' } }).models.currentLabel, 'Pi 模型');
});

test('thinking follows explicit Pi metadata in canonical order and stays default for missing or ignored metadata', () => {
  const pi = { ...scoped, harness: 'pi' };
  const restricted = composerChoices({ ...pi, preference: { model: 'share/model', thinking: 'high' } });
  assert.deepEqual(thinkingLevels(restricted), ['off', 'high']); assert.equal(restricted.thinking.value, 'high');
  assert.equal(composerChoices({ ...pi, preference: { model: 'share/model', thinking: 'medium' } }).thinking.value, '');
  for (const model of ['share/no-thinking', 'shared-id', '']) {
    const choices = composerChoices({ ...pi, preference: { model, thinking: 'high' } });
    assert.deepEqual(thinkingLevels(choices), []); assert.equal(choices.thinking.value, ''); assert.equal(choices.thinking.disabled, true);
  }
  const defaults = composerChoices({ ...pi, scopeEngines: [{ ...scopeEngines[0], models: [{ harness: 'pi', id: 'default', thinking: ['high', 'low'] }] }], preference: { thinking: 'high' } });
  assert.deepEqual(thinkingLevels(defaults), ['low', 'high']); assert.equal(defaults.thinking.value, 'high');
  for (const harness of ['codex', 'claude']) {
    const choices = composerChoices({ ...scoped, harness, scopeEngines: [{ ...scopeEngines[0], models: [{ harness, id: 'default', thinking: ['high'] }] }], preference: { thinking: 'high' } });
    assert.deepEqual(thinkingLevels(choices), []); assert.equal(choices.thinking.value, ''); assert.equal(choices.thinking.disabled, true);
  }
});

test('native selection needs scoped engine entitlement plus access grant and never becomes a fallback', () => {
  const native = composerChoices({ ...scoped, preference: { access: 'native_full' } });
  assert.deepEqual(native.access.allowed, ['readonly', 'worktree', 'native_full']); assert.equal(native.access.value, 'native_full');
  assert.match(native.access.nativeReason, /逐工具审批.*沙箱/);
  for (const values of [
    { models, scopeAccess: scoped.scopeAccess },
    { ...scoped, scopeAccess: ['readonly', 'worktree'] },
    { ...scoped, harness: 'codex' },
    { ...scoped, scopeEngines: [{ ...scopeEngines[0], nativeFull: [] }] },
  ]) {
    const choices = composerChoices({ ...values, preference: { access: 'native_full' } });
    assert.equal(choices.access.allowed.includes('native_full'), false); assert.equal(choices.access.value, 'worktree');
    assert.match(choices.fallbackNotice ?? '', /完全访问.*审批模式/);
  }
  for (const access of [undefined, 'full', 'unknown']) assert.equal(composerChoices({ ...scoped, preference: { access } }).access.value, 'worktree');
  assert.equal(composerChoices({ ...scoped, scopeAccess: ['native_full'] }).access.value, 'readonly', 'native cannot become a default even with no ordinary grants');
});

test('readonly and legacy downgrade notices retain the actual blocking reason', () => {
  const readonly = composerChoices({ scopeAccess: ['readonly'], preference: { access: 'full' } });
  assert.deepEqual(readonly.access.allowed, ['readonly']); assert.equal(readonly.access.value, 'readonly');
  assert.equal(readonly.fallbackNotice, '当前范围不支持项目目录（审批），已切换为只读模式。');
  assert.equal(composerChoices({ scopeAccess: ['readonly'] }).fallbackNotice, '当前范围不支持审批模式，已切换为只读模式。');
  assert.equal(runtimeErrorMessage({ code: 'scope_forbidden' }), '当前范围未授权写入或执行，无法使用完全访问。');
  assert.match(runtimeErrorMessage({ code: 'native_full_unavailable' }), /Runner.*项目授权/);
  assert.match(runtimeErrorMessage({ code: 'native_full_operator_only' }), /逐次确认/);
});

test('storage sanitization never persists or restores native or promotes legacy full', () => {
  for (const access of ['full', 'native_full', 'unknown', undefined]) {
    const input = { harness: 'pi', model: 'share/model', thinking: 'high', access }, before = structuredClone(input);
    const stored = safeComposerPreference(input);
    assert.deepEqual(stored, { harness: 'pi', model: 'share/model', thinking: 'high', access: 'worktree' });
    assert.deepEqual(input, before); assert.equal(JSON.stringify(stored).includes('native_full'), false);
    assert.deepEqual(safeComposerPreference(JSON.parse(JSON.stringify(stored))), stored);
  }
  assert.equal(safeComposerPreference({ access: 'readonly' }).access, 'readonly');
  for (const value of [null, undefined, [], 'native_full', { harness: ['pi'], model: 4, thinking: 'unknown' }]) assert.deepEqual(safeComposerPreference(value), { harness: '', model: '', thinking: '', access: 'worktree' });
});

test('model search matches visible label, ID, engine and provider, preserving hostile text as plain data', () => {
  const label = '<img src=x onerror=bad()> Alpha', input = [{ harness: 'pi', id: 'Acme/alpha-v3', label, thinking: [] }];
  const entries = composerChoices({ models: input }).models.options;
  for (const query of [' ALPHA ', 'ALPHA-V3', 'acme', 'Pi', 'PI · ACME', '<IMG SRC=X']) assert.equal(filterComposerModels(entries, query).length, 1, query);
  assert.deepEqual(filterComposerModels(entries, 'missing'), []);
  assert.deepEqual(filterComposerModels(entries), entries);
  assert.equal(entries[0]?.label, label); assert.equal(entries[0]?.provider, 'Acme'); assert.equal(input[0]?.label, label);
});

test('optimistic, queued and persisted native turns retain actual settings without elevating legacy turns', () => {
  for (const access of ['full', 'native_full']) {
    const settings = { harness: 'pi', model: 'share/model', thinking: 'high', access };
    const payload = eventInput({ ...base, ...settings }), dedupeKey = 'delivery';
    const [optimistic] = agentOptimisticTurns([], { ...payload, dedupeKey });
    const [queued] = agentOptimisticTurns([{ id: 'event', scopeKey, status: 'pending', payload }]);
    const [persisted] = agentThreadTurns({ session: { id: sessionId, scopeKey }, events: [{ id: 'event', scopeKey, sessionId, status: 'done', payload }] });
    assert.ok(optimistic && queued && persisted); assert.equal(optimistic.optimistic, true); assert.equal(queued.queued, true);
    for (const turn of [optimistic, queued, persisted]) {
      assert.deepEqual({ harness: turn.harness, model: turn.model, thinking: turn.thinking, access: turn.access }, settings);
      assert.equal(turn.text, '检查测试');
    }
  }
});

test('session facts append the latest exact-scope event mode with distinct legacy and native labels', () => {
  const session = { id: sessionId, scopeKey, harness: 'pi', model: 'share/model' };
  const event = { scopeKey, sessionId, createdAt: 15, payload: { access: 'full' } };
  const events = [event, { ...event, scopeKey: 'runner:other', createdAt: 25 }, { ...event, createdAt: 5, payload: { access: 'readonly' } }];
  assert.deepEqual(sessionFacts(session, events).at(-1), { label: '访问模式', text: '项目目录（审批）' });
  assert.deepEqual(sessionFacts(session, [...events, { ...event, createdAt: 20, payload: { access: 'native_full' } }]).at(-1), { label: '访问模式', text: '完全访问' });
  assert.equal(sessionFacts(session, [...events, { ...event, createdAt: 20, payload: {} }]).some(fact => fact.label === '访问模式'), false);
});
