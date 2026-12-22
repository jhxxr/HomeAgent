import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as workspaceModel from '../public/workspace-model.js';
import * as consoleModel from '../public/console-model.js';
import { approvalAvailability, approvalPreview, runtimeErrorMessage } from '../public/runtime-model.js';
import { workspaceView } from '../src/server/workspace-view.js';
import { dashboard } from '../src/server/dashboard.js';
import { workCreateSchema, workRevisionSchema, workDecisionAnswerSchema, workResumeSchema } from '../src/shared/workspace.js';

const source = (file: string) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const { artifactContentUrl, artifactSelectionLocation, createWorkspaceRequests, workConditions, workState, workspaceCreateInput, workspaceDecisionInput, workspaceDetail, workspaceList, workspaceReceipt, workspaceResumeInput, workspaceRevisionInput, workspaceExecutionChoices, workspaceExecutionPreferences, workspacePreferencesRevisionInput } = workspaceModel;
const scopeA = 'runner-a:project', scopeB = 'runner-b:project';
const scopes = [scopeA, scopeB].map((scopeKey, index) => ({ scopeKey, deviceId: `device-${index}`, projectId: 'project', enabled: true }));
const executionReports = [
  { scopeKey: scopeA, defaultHarness: 'codex', harnesses: ['codex', 'claude', 'pi'], models: [
    { harness: 'codex', id: 'default' }, { harness: 'codex', id: 'unsupported-override' },
    { harness: 'claude', id: 'same-model', label: 'Claude model', thinking: ['max'] },
    { harness: 'pi', id: 'same-model', label: 'Pi <script>literal label</script>', thinking: ['high', 'low', 'unknown'] },
    { harness: 'pi', id: 'provider/no-thinking' },
  ] },
  { scopeKey: scopeB, defaultHarness: 'pi', harnesses: ['pi'], models: [{ harness: 'pi', id: 'remote/model', thinking: ['medium'] }] },
];
function work(overrides: Record<string, any> = {}) {
  return {
    id: randomUUID(), scopeKey: scopeA, title: 'Deliver an installation guide', goal: 'Write and verify an installation guide.', plan: 'Read the current installation flow.\nWrite the guide and verify the commands.',
    revision: 1, status: 'accepted', constraints: ['Preserve existing files'], materials: [],
    acceptanceConditions: [{ id: 'checks', text: 'Installation commands pass', verification: 'command' }, { id: 'guide', text: 'A guide is available', verification: 'artifact' }],
    tasks: [{ id: 'guide', title: 'Write and verify the guide', instructions: 'Write an installation guide', kind: 'implementation', conditionIds: ['checks', 'guide'], dependsOn: [], status: 'queued', attempts: 0, evidenceIds: [] }],
    artifacts: [], evidence: [], decisions: [],
    revisions: [{ number: 1, request: 'Write and verify the guide.', source: 'operator', createdAt: 100 }], history: [],
    usage: { runs: 0, wallTimeMs: 0 }, preferences: { maxRuns: 12, maxWallTimeMs: 3600000, allowedHarnesses: ['codex', 'claude', 'pi'] }, acceptedAt: 100, updatedAt: 200,
    ...overrides,
  };
}
function artifact(owner: any, overrides: Record<string, any> = {}) {
  return { id: randomUUID(), workId: owner.id, taskId: 'guide', revision: owner.revision, title: 'Installation guide', path: 'guide.html', mediaType: 'text/html', bytes: 240, sha256: 'a'.repeat(64), createdAt: 300, published: true, ...overrides };
}
function commandEvidence(owner: any, overrides: Record<string, any> = {}) {
  return { id: `${randomUUID()}_checks`, taskId: 'guide', revision: owner.revision, conditionIds: ['checks'], kind: 'command', passed: true, summary: 'Installation verified', command: { executable: 'node', args: ['--version'], exitCode: 0, output: 'v24.14.0' }, sha256: 'b'.repeat(64), createdAt: 310, runId: randomUUID(), ...overrides };
}
function completed() {
  const result = work({ status: 'completed' });
  result.delivery = { taskId: '__delivery', sourceTaskIds: ['guide'], treeOid: 'c'.repeat(40), manifestDigest: 'd'.repeat(64) };
  result.published = { treeOid: 'c'.repeat(40), manifestDigest: 'd'.repeat(64) };
  result.artifacts = [artifact(result, { taskId: '__delivery' })];
  result.evidence = [commandEvidence(result), commandEvidence(result, { id: 'file-guide', conditionIds: ['guide'], kind: 'file', path: 'guide.html', command: undefined, sha256: 'a'.repeat(64) })].map(item => ({ ...item, taskId: '__delivery', treeOid: result.published.treeOid, manifestDigest: result.published.manifestDigest }));
  result.tasks[0].status = 'verified'; result.tasks[0].evidenceIds = [];
  result.tasks.push({ ...result.tasks[0], id: '__delivery', title: 'Final combined verification', kind: 'delivery', dependsOn: ['guide'], evidenceIds: result.evidence.map((item: any) => item.id) }); return result;
}
function decision(owner: any, overrides: Record<string, any> = {}) {
  return { id: randomUUID(), revision: owner.revision, key: 'format', question: 'Keep the existing command format?', options: ['Keep it', 'Use the new format'], taskIds: ['guide'], ...overrides };
}

function deferred<T = any>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject };
}
const settle = async () => { for (let index = 0; index < 3; index++) await new Promise<void>(resolve => setImmediate(resolve)); };

test('workspace forms produce the real strict backend contract and retain all condition ownership', () => {
  const input = workspaceCreateInput({ scopeKey: scopeA, goal: '  Produce the guide  ', plan: 'Read\nVerify', acceptanceCriteria: 'Command passes\nGuide opens', constraints: 'Preserve originals' });
  const parsed = workCreateSchema.parse({ ...input, requestKey: randomUUID() });
  assert.equal(parsed.goal, 'Produce the guide'); assert.equal(parsed.plan, 'Read\nVerify');
  assert.deepEqual(parsed.constraints, ['Preserve originals']);
  assert.deepEqual(parsed.tasks[0]!.conditionIds, parsed.acceptanceConditions.map(item => item.id));
  assert.ok(parsed.acceptanceConditions.every(item => item.verification === 'command'));
  for (const bad of [{ goal: '' }, { acceptanceCriteria: '' }, { goal: 'bad\0value' }, { acceptanceCriteria: 'x\n'.repeat(65) }, { constraints: 'x'.repeat(2001) }]) assert.throws(() => workspaceCreateInput({ scopeKey: scopeA, goal: 'goal', acceptanceCriteria: 'check', ...bad }));
  const owner = work(); owner.artifacts = [artifact(owner)];
  const revision = workspaceRevisionInput({ text: 'Support Windows too', location: 'Windows section', artifactId: owner.artifacts[0].id, acceptanceCriteria: 'New command passes\nNew command passes' }, owner);
  const updated = workRevisionSchema.parse({ ...revision, requestKey: randomUUID() });
  assert.equal(updated.expectedRevision, 1); assert.equal(updated.locator?.artifactId, owner.artifacts[0].id);
  assert.equal(updated.acceptanceConditions?.length, 3);
  assert.equal(updated.acceptanceConditions?.[1]?.verification, 'artifact', 'retained conditions keep their verification mode');
  assert.ok(updated.tasks!.some(task => task.conditionIds.includes(updated.acceptanceConditions![2]!.id)));
  assert.throws(() => workspaceRevisionInput({ text: 'change', artifactId: randomUUID() }, owner));
});

test('condition bindings accept only literal command arguments or a normalized relative file and survive revisions', () => {
  const values = { scopeKey: scopeA, goal: 'Export', acceptanceCriteria: 'Output exists\nTotals match\nLooks good', checks: [
    { text: 'Totals match', mode: 'command', executable: 'verify', args: '["two words","--csv"]' },
    { text: 'Output exists', mode: 'artifact', path: 'out/result.csv' },
  ] };
  const result = workCreateSchema.parse({ ...workspaceCreateInput(values), requestKey: 'create' });
  assert.equal(result.acceptanceConditions[0]!.artifactPath, 'out/result.csv');
  assert.deepEqual(result.acceptanceConditions[1]!.command, { executable: 'verify', args: ['two words', '--csv'] });
  assert.equal(result.acceptanceConditions[2]!.command, undefined);
  const revised = workspaceRevisionInput({ ...values, text: 'Add checks' }, work());
  assert.deepEqual(revised.acceptanceConditions!.at(-2)!.command, result.acceptanceConditions[1]!.command);
  for (const bad of [{ mode: 'artifact', path: '../escape' }, { mode: 'command', executable: 'node', args: 'a b' }, { mode: 'command', executable: 'node', args: '[1]' }]) {
    assert.throws(() => workspaceCreateInput({ ...values, checks: [{ text: 'Output exists', ...bad }] }));
  }
  assert.throws(() => workCreateSchema.parse({ ...result, acceptanceConditions: [{ ...result.acceptanceConditions[0], command: { executable: 'verify' } }] }), /Bind a command/);
});

test('execution choices use exact scoped reports and never invent models or ignored thinking overrides', () => {
  const input = { scopeKey: scopeA, scopeEngines: executionReports, preference: { preferredHarness: 'pi', model: 'same-model', thinking: 'high' } }, before = structuredClone(input);
  const choices = workspaceExecutionChoices(input);
  assert.deepEqual(input, before); assert.deepEqual(choices.engines.map(item => item.id), ['codex', 'claude', 'pi']);
  assert.deepEqual(choices.models.map(item => item.id), ['same-model', 'provider/no-thinking']);
  assert.deepEqual(choices.thinkingLevels.map(item => item.id), ['low', 'high']); assert.equal(choices.preference.thinking, 'high');
  assert.equal(choices.models[0].label, 'Pi <script>literal label</script>');
  assert.deepEqual(workspaceExecutionChoices({ ...input, scopeKey: scopeB }).preference, { preferredHarness: 'pi', model: '', thinking: '' });
  for (const scopeEngines of [undefined, null, [], [{ scopeKey: scopeA, models: executionReports[0].models }]]) {
    const fallback = workspaceExecutionChoices({ ...input, scopeEngines });
    assert.deepEqual(fallback.engines, []); assert.deepEqual(fallback.models, []); assert.deepEqual(fallback.preference, { preferredHarness: '', model: '', thinking: '' });
  }
  for (const preferredHarness of ['claude', 'codex']) {
    const selected = workspaceExecutionChoices({ ...input, preference: { preferredHarness, model: 'same-model', thinking: 'max' } });
    assert.deepEqual(selected.thinkingLevels, []); assert.equal(selected.preference.thinking, '');
    if (preferredHarness === 'codex') assert.deepEqual(selected.models, []);
  }
  const malformed = workspaceExecutionChoices({ ...input, scopeEngines: [{ ...executionReports[0], models: [...executionReports[0].models, null, { harness: 'pi', id: '<img>' }, { harness: 'pi', id: 'same-model' }, { harness: 'other', id: 'bad' }] }] });
  assert.deepEqual(malformed.models, choices.models);
});

test('execution preference revisions preserve automation and budgets and use the existing strict work contract', () => {
  const owner = work({ preferences: { allowedHarnesses: ['claude'], preferredHarness: 'claude', model: 'old-model', thinking: 'high', automation: { allowFileWrites: true, allowDeclaredChecks: true }, maxRuns: 27, maxWallTimeMs: 700000, maxConcurrentTasks: 3 } });
  const original = structuredClone(owner.preferences);
  const selection = { preferredHarness: 'pi', model: 'same-model', thinking: 'low' };
  const payload = workspacePreferencesRevisionInput(selection, owner), parsed = workRevisionSchema.parse({ ...payload, requestKey: randomUUID() });
  assert.equal(parsed.expectedRevision, 1); assert.equal(parsed.preferences?.preferredHarness, 'pi'); assert.equal(parsed.preferences?.model, 'same-model'); assert.equal(parsed.preferences?.thinking, 'low');
  assert.deepEqual(parsed.preferences?.allowedHarnesses, ['claude', 'pi']); assert.deepEqual(parsed.preferences?.automation, original.automation);
  assert.equal(parsed.preferences?.maxRuns, 27); assert.equal(parsed.preferences?.maxWallTimeMs, 700000); assert.equal(parsed.preferences?.maxConcurrentTasks, 3); assert.deepEqual(owner.preferences, original);
  const defaults = workspaceExecutionPreferences({}, original);
  assert.equal(Object.hasOwn(defaults, 'preferredHarness'), false); assert.equal(Object.hasOwn(defaults, 'model'), false); assert.equal(Object.hasOwn(defaults, 'thinking'), false); assert.deepEqual(defaults.automation, original.automation);
  const created = workCreateSchema.parse({ ...workspaceCreateInput({ scopeKey: scopeA, goal: 'Goal', acceptanceCriteria: 'Check', execution: selection, allowFileWrites: true }), requestKey: randomUUID() });
  assert.equal(created.preferences.preferredHarness, 'pi'); assert.equal(created.preferences.model, 'same-model'); assert.equal(created.preferences.thinking, 'low'); assert.equal(created.preferences.automation.allowFileWrites, true);
  for (const values of [{ preferredHarness: 'constructor' }, { preferredHarness: 'pi', model: 'bad model' }, { model: 'same-model' }, { preferredHarness: 'pi', thinking: 'turbo' }, { preferredHarness: 'claude', thinking: 'high' }]) assert.throws(() => workspaceExecutionPreferences(values));
});

test('only current revision evidence of the correct verification kind can complete a work', () => {
  const owner = completed(); assert.equal(workState(owner).complete, true);
  const revised = { ...owner, revision: 2 };
  assert.deepEqual(workConditions(revised).map(item => item.state), ['pending', 'pending']);
  assert.equal(workState(revised).complete, false);
  const fileOnly = { ...owner, evidence: owner.evidence.map((item: any) => ({ ...item, kind: 'file', command: undefined })) };
  assert.equal(workConditions(fileOnly)[0].state, 'pending'); assert.equal(workState(fileOnly).complete, false);
  const otherModule = { ...owner, evidence: owner.evidence.map((item: any) => ({ ...item, taskId: 'unrelated' })) };
  assert.equal(workState(otherModule).complete, false);
  const failedCommand = { ...owner, evidence: owner.evidence.map((item: any) => item.kind === 'command' ? { ...item, command: { ...item.command, exitCode: 1 } } : item) };
  assert.equal(workState(failedCommand).complete, false);
  assert.equal(workState({ ...owner, tasks: [{ ...owner.tasks[0], status: 'running' }] }).complete, false);
  assert.equal(workState({ ...owner, decisions: [decision(owner)] }).complete, false);
  assert.equal(workState({ ...owner, status: 'running', sessions: [{ status: 'done' }] }).complete, false);
  assert.equal(workState({ ...owner, artifacts: [] }).complete, false);
  for (const change of [{ delivery: undefined }, { published: undefined }, { published: { ...owner.published, treeOid: 'e'.repeat(40) } }, { evidence: owner.evidence.map((item: any) => ({ ...item, treeOid: 'e'.repeat(40) })) }, { evidence: owner.evidence.map((item: any) => ({ ...item, manifestDigest: 'e'.repeat(64) })) }, { evidence: owner.evidence.map((item: any) => ({ ...item, taskId: 'guide' })) }, { artifacts: owner.artifacts.map((item: any) => ({ ...item, published: false })) }]) assert.equal(workState({ ...owner, ...change }).complete, false, 'intermediate or mismatched delivery records cannot complete the work');
  const revision = workspaceRevisionInput({ text: 'A new requirement', acceptanceCriteria: 'A further check' }, owner);
  assert.ok(revision.tasks!.every((item: any) => item.id !== '__delivery' && item.kind !== 'delivery'), 'trusted generated stages never go back through the ordinary module input schema');
  workRevisionSchema.parse({ ...revision, requestKey: randomUUID() });
});

test('new unbound delivery records only render complete for the same operator-accepted run and tree', () => {
  const owner = completed(), runId = randomUUID();
  owner.delivery.runId = runId;
  owner.evidence = owner.evidence.map((item: any) => ({ ...item, runId }));
  assert.equal(workState(owner).complete, false);
  const acceptance = { ...owner.published, runId, conditionIds: ['checks', 'guide'] };
  owner.decisions = [decision(owner, { answer: '确认通过', source: 'operator', acceptance })];
  assert.equal(workState(owner).complete, true);
  for (const change of [{ source: 'mcp:assistant' }, { answer: '退回修改' }, { acceptance: { ...acceptance, runId: randomUUID() } },
    { acceptance: { ...acceptance, treeOid: 'e'.repeat(40) } }, { acceptance: { ...acceptance, conditionIds: ['checks'] } }]) {
    assert.equal(workState({ ...owner, decisions: [{ ...owner.decisions[0], ...change }] }).complete, false);
  }
});

test('API boundary rejects mismatched identities and filters exact scopes without constructing arbitrary URLs', () => {
  const a = work(), b = work({ scopeKey: scopeB });
  const result = workspaceList({ works: [a, b], scopes, enabled: true, configured: true, localCli: true }, scopeA);
  assert.deepEqual(result.works.map(item => item.id), [a.id]);
  assert.equal(workspaceDetail({ work: a, approvals: [{ id: randomUUID(), scopeKey: scopeB }] }, { id: a.id, scopeKey: scopeA }).approvals.length, 0);
  assert.throws(() => workspaceDetail({ work: b }, { id: a.id }));
  assert.throws(() => workspaceReceipt({ work: b }, { scopeKey: scopeA }));
  assert.throws(() => workspaceList({ workspaces: [], scopes, enabled: true, configured: true }));
  const art = artifact(a), url = artifactContentUrl(a.id, art.id);
  assert.equal(url, `/api/workspaces/${a.id}/artifacts/${art.id}/content`);
  for (const bad of ['https://evil.example', '../keys', 'javascript:alert(1)', '<iframe>']) assert.throws(() => artifactContentUrl(a.id, bad));
});

test('artifact selection records normalized visible coordinates with explicit preview dimensions', () => {
  assert.match(artifactSelectionLocation({ x: .25, y: .5, width: .1, height: .2 }, { width: 800, height: 600 }), /x=0\.2500, y=0\.5000.*宽=0\.1000, 高=0\.2000.*800 × 600 px/);
  assert.match(artifactSelectionLocation({ x: 1.4, y: -.2 }, { width: 390, height: 600 }), /x=1\.0000, y=0\.0000/);
  assert.throws(() => artifactSelectionLocation({ x: .5, y: .5 }, { width: 0, height: 600 }));
});

test('decisions and recovery use current requirement guards and never wake exhausted work', () => {
  const owner = work(), question = decision(owner);
  assert.equal(workDecisionAnswerSchema.parse({ ...workspaceDecisionInput({ answer: 'Keep it' }, owner, question), requestKey: randomUUID() }).expectedRevision, 1);
  assert.throws(() => workspaceDecisionInput({ answer: 'Keep it' }, owner, { ...question, revision: 2 }));
  assert.throws(() => workspaceDecisionInput({ answer: 'Keep it' }, owner, { ...question, answer: 'already' }));
  owner.tasks[0].status = 'stalled';
  const resume = workResumeSchema.parse({ ...workspaceResumeInput({ evidence: 'The missing executable is now installed.' }, owner), requestKey: randomUUID() });
  assert.deepEqual(resume.taskIds, ['guide']);
  assert.throws(() => workspaceResumeInput({ evidence: 'New evidence' }, { ...owner, status: 'budget_exhausted' }));
});

test('ambiguous retries preserve both the request key and original revision until a definite rejection', () => {
  let sequence = 0; const tickets = createWorkspaceRequests(() => `request-${++sequence}`);
  const first = tickets.prepare('revise', { expectedRevision: 1, request: 'Windows support' });
  tickets.reject('revise', new Error('connection lost'));
  assert.deepEqual(tickets.prepare('revise', { expectedRevision: 2, request: 'Windows support' }), first);
  tickets.reject('revise', { status: 503 });
  assert.deepEqual(tickets.prepare('revise', { expectedRevision: 3, request: 'Windows support' }), first);
  tickets.reject('revise', { status: 409 });
  const retry = tickets.prepare('revise', { expectedRevision: 3, request: 'Windows support' });
  assert.equal(retry.expectedRevision, 3); assert.notEqual(retry.requestKey, first.requestKey);
  const changed = tickets.prepare('revise', { expectedRevision: 3, request: 'Changed requirement' });
  assert.notEqual(changed.requestKey, retry.requestKey);
  const before = tickets.prepare('mapped', { expectedRevision: 1, request: 'Change', acceptanceConditions: [{ id: 'old' }] }, { text: 'Change', acceptance: 'Check' });
  assert.deepEqual(tickets.prepare('mapped', { expectedRevision: 4, request: 'Change', acceptanceConditions: [{ id: 'new' }] }, { text: 'Change', acceptance: 'Check' }), before);
});

/** Small DOM harness executes the shipped controller and view; no browser or extra dependency. */
async function harness(t: any, initial: any[] = [work()], shell = false, search = '', hash = shell ? '' : '#workspaces') {
  let document: any;
  const listeners = new Map<string, Function[]>(), windowListeners = new Map<string, Function[]>();
  class Element {
    children: Element[] = []; parent?: Element; attributes = new Map<string, string>(); dataset: Record<string, string> = {}; listeners = new Map<string, Function[]>();
    className = ''; id = ''; name = ''; type = ''; hidden = false; disabled = false; required = false; tabIndex = 0; checked = false; open = false;
    private content = ''; private selected: string | undefined;
    constructor(public tagName: string) {}
    get textContent(): string { return this.content + this.children.map(child => child.textContent).join(''); }
    set textContent(value: string) { this.content = String(value); this.replaceChildren(); }
    get value(): string { return this.tagName === 'select' ? this.selected === undefined ? this.options[0]?.value || '' : this.options.some(item => item.value === this.selected) ? this.selected : '' : this.selected || ''; }
    set value(value: string) { this.selected = String(value); }
    get options(): Element[] { return this.querySelectorAll('option'); }
    get classList() {
      const toggle = (name: string, force?: boolean) => { const names = new Set(this.className.split(/\s+/).filter(Boolean)); const add = force ?? !names.has(name); if (add) names.add(name); else names.delete(name); this.className = [...names].join(' '); return add; };
      return { toggle, add: (name: string) => toggle(name, true), remove: (name: string) => toggle(name, false), contains: (name: string) => this.className.split(/\s+/).includes(name) };
    }
    append(...items: Element[]) { for (const item of items) { if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item); item.parent = this; this.children.push(item); } }
    replaceChildren(...items: Element[]) { for (const item of this.children) item.parent = undefined; this.children = []; if (this.tagName === 'select') this.selected = undefined; this.append(...items); }
    setAttribute(name: string, value: any) { const text = String(value); this.attributes.set(name, text); if (name === 'tabindex') this.tabIndex = Number(text); if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = text; if (['id', 'name', 'type', 'value', 'class'].includes(name)) (this as any)[name === 'class' ? 'className' : name] = text; }
    getAttribute(name: string): string | null { if (name === 'hidden') return this.hidden ? '' : null; if (name === 'disabled') return this.disabled ? '' : null; if (name.startsWith('data-')) return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] ?? null; if (name === 'id') return this.id || null; if (name === 'class') return this.className || null; return this.attributes.get(name) ?? null; }
    removeAttribute(name: string) { this.attributes.delete(name); }
    showModal() { this.open = true; this.setAttribute('open', ''); }
    close() { this.open = false; this.removeAttribute('open'); void this.emit('close'); }
    contains(item: Element): boolean { return item === this || this.children.some(child => child.contains(item)); }
    matches(selector: string): boolean {
      return selector.split(/,(?![^\[]*\])/).some(part => {
        let rest = part.trim();
        const exclusions = [...rest.matchAll(/:not\(([^()]*)\)/g)];
        if (exclusions.some(match => this.matches(match[1]!))) return false;
        rest = rest.replace(/:not\([^()]*\)/g, '');
        const tag = /^[a-z][\w-]*/i.exec(rest);
        if (tag) { if (this.tagName !== tag[0].toLowerCase()) return false; rest = rest.slice(tag[0].length); }
        while (rest) {
          const token = /^(?:([.#])([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\])/.exec(rest);
          assert.ok(token, `unsupported selector ${part}`);
          if (token[1] === '#' && this.id !== token[2] || token[1] === '.' && !this.classList.contains(token[2]!)) return false;
          if (token[3]) { const value = this.getAttribute(token[3]); if (value === null || token[4] !== undefined && value !== token[4] || token[5] !== undefined && value !== token[5] || token[6] !== undefined && value !== token[6]) return false; }
          rest = rest.slice(token[0].length);
        }
        return true;
      });
    }
    closest(selector: string): Element | undefined { return this.matches(selector) ? this : this.parent?.closest(selector); }
    querySelectorAll(selector: string): Element[] { const split = selector.indexOf(' ['); if (split >= 0) return this.querySelectorAll(selector.slice(0, split)).flatMap(item => item.querySelectorAll(selector.slice(split + 1))); return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    focus(_options?: any) { const prior = document.activeElement; document.activeElement = this; if (prior !== this) void prior?.emit('focusout'); }
    addEventListener(name: string, listener: Function) { this.listeners.set(name, [...this.listeners.get(name) ?? [], listener]); }
    get hash() { const href = this.getAttribute('href'); return href?.startsWith('#') ? href : ''; }
    click() { return this.emit('click'); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); this.parent = undefined; }
    getBoundingClientRect() { return { left: 20, top: 40, width: 800, height: 600 }; }
    async emit(name: string, details: Record<string, any> = {}) {
      if (name === 'click' && this.disabled) return;
      const event = { ...details, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (let current: Element | undefined = this; current; current = current.parent) for (const listener of current.listeners.get(name) ?? []) await listener(event);
      for (const listener of listeners.get(name) ?? []) await listener(event);
      if (name === 'click' && !event.defaultPrevented) {
        const href = this.closest('a')?.getAttribute('href');
        if (href?.startsWith('#')) location.hash = href; else if (href) location.href = href;
      }
      return event;
    }
  }
  const body = new Element('body'), stack = [body];
  for (const match of (shell ? dashboard : workspaceView).matchAll(/<\/?([a-z][\w-]*)\b[^>]*>/gi)) {
    const tag = match[1]!.toLowerCase();
    if (match[0].startsWith('</')) { assert.equal(stack.at(-1)?.tagName, tag); stack.pop(); continue; }
    const item = new Element(tag), attrs = match[0].slice(tag.length + 1, -1);
    for (const attr of attrs.matchAll(/([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?/g)) { const name = attr[1]!, value = attr[2] ?? attr[3] ?? ''; item.setAttribute(name, value); if (['hidden', 'disabled', 'required', 'checked'].includes(name)) (item as any)[name] = true; }
    stack.at(-1)!.append(item); if (!['link', 'input', 'img', 'br', 'hr', 'meta'].includes(tag) && !match[0].endsWith('/>')) stack.push(item);
  }
  document = { body, activeElement: body, hidden: false, getElementById: (id: string) => body.querySelector(`#${id}`), querySelector: (selector: string) => body.querySelector(selector), querySelectorAll: (selector: string) => body.querySelectorAll(selector), createElement: (tag: string) => new Element(tag), createElementNS: (_namespace: string, tag: string) => new Element(tag), addEventListener: (name: string, listener: Function) => listeners.set(name, [...listeners.get(name) ?? [], listener]) };
  const works = new Map<string, any>(initial.map(item => [item.id, item])), handlers = new Map<string, Function>(), calls: any[] = [], notifications: any[] = [], timers = new Map<number, { callback: Function; delay: number }>();
  let nextTimer = 1;
  const server: any = { scopes: structuredClone(scopes), enabled: true, configured: true, localCli: true, approvals: [] };
  const runtime: any = { scopeEngines: structuredClone(executionReports), models: [{ harness: 'pi', id: 'global/stale-model', thinking: ['max'] }] };
  const api = async (url: string, payload?: any, options?: any) => {
    calls.push({ url, payload: payload === undefined ? undefined : structuredClone(payload), options });
    if (handlers.has(url)) return handlers.get(url)!(payload, options);
    if (url === '/api/runtime/state' && payload === undefined) return structuredClone(runtime);
    const [path, query = ''] = url.split('?');
    if (path === '/api/workspaces' && payload === undefined) { const scopeKey = new URLSearchParams(query).get('scopeKey'); return structuredClone({ ...server, works: [...works.values()].filter(item => !scopeKey || item.scopeKey === scopeKey) }); }
    if (path === '/api/workspaces' && payload) {
      const parsed = workCreateSchema.parse(payload), result = work({ ...parsed, id: randomUUID() }); works.set(result.id, result); return { work: structuredClone(result), inserted: true };
    }
    const id = path!.split('/')[3], owner = works.get(id!);
    if (owner && payload === undefined) return { work: structuredClone(owner), runs: [], approvals: structuredClone(server.approvals) };
    throw Object.assign(new Error('No handler for ' + url), { status: 404 });
  };
  const fullNavigations: string[] = [], managementVisibility: boolean[] = [], scopeFormRequests: string[] = [];
  let currentHash = hash;
  const location = {
    pathname: '/', search,
    get hash() { return currentHash; },
    set hash(value: string) {
      const next = value && !value.startsWith('#') ? `#${value}` : value;
      if (next === currentHash) return;
      currentHash = next;
      void Promise.resolve().then(async () => { for (const listener of windowListeners.get('hashchange') ?? []) await listener(); });
    },
    get href() { return `http://fixture.local${this.pathname}${this.search}${currentHash}`; },
    set href(value: string) { fullNavigations.push(value); },
    assign: (value: string) => fullNavigations.push(value), replace: (value: string) => fullNavigations.push(value), reload: () => fullNavigations.push('reload'),
  };
  const history = { replaceState: (_state: any, _title: string, value: string) => { const next = new URL(value, location.href); location.pathname = next.pathname; currentHash = next.hash; location.search = next.search; } };
  const code = (await source('public/workspace.js')).replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
  const create = runInNewContext(code + '\ncreateWorkspaceConsole;', { ...workspaceModel, approvalAvailability, approvalPreview, runtimeErrorMessage, document, location, history, crypto: { randomUUID }, URLSearchParams,
    setTimeout: (callback: Function, delay: number) => { const id = nextTimer++; timers.set(id, { callback, delay }); return id; }, clearTimeout: (id: number) => timers.delete(id),
  });
  let controller: any, shellController: any;
  if (shell) {
    const window = { addEventListener: (name: string, listener: Function) => windowListeners.set(name, [...windowListeners.get(name) ?? [], listener]), scrollTo() {} };
    const code = (await source('public/console.js')).replace(/^import[^\n]+\r?\n/gm, '').replace(/^export /gm, '');
    const createShell = runInNewContext(code + '\ncreateConsole;', { ...consoleModel, document, location, history, window, setInterval() {} });
    const entry = (await source('public/dashboard.js')).replace(/^import[^\n]+\r?\n/gm, '');
    document.getElementById('runtimeManageScopes')?.addEventListener('click', () => scopeFormRequests.push('runtimeManageScopes'));
    runInNewContext(entry, {
      document, location, history, window, AbortSignal,
      createConsole: (options: any) => { shellController = createShell(options); return shellController; },
      createRuntimeManagement: () => ({ setVisible: (visible: boolean) => managementVisibility.push(visible), update() {}, refresh: async () => {}, openScopes: () => document.getElementById('runtimeManageScopes')?.click() }),
      createWorkspaceConsole: (options: any) => { controller = create({ ...options, api }); return controller; },
      createAssistControls: () => ({ update() {} }), createPermissionEditors: () => ({ update() {} }), createProjectTargets: () => ({ value: () => ({}) }),
      setTimeout() {}, clearTimeout() {},
      fetch: async (url: string) => {
        assert.equal(url, '/api/state', 'tab navigation only requests the existing same-origin state API');
        return { ok: true, status: 200, json: async () => ({ csrf: 'fixture-csrf', publicUrl: 'http://fixture.local', version: '2.3.2', clientCount: 0,
          devices: [], jobs: [], audit: [], authorizations: [], tokens: [], sessions: [], clients: [] }) };
      },
    });
    await settle();
  } else {
    document.getElementById('console-view-workspaces').hidden = false; // Standalone controller fixtures select the workspace panel explicitly.
    controller = create({ api, notify: (...args: any[]) => notifications.push(args) });
    controller.update({ devices: [{ id: 'device-0', name: 'Development A', online: true, projects: [{ id: 'project', name: 'Project A' }] }, { id: 'device-1', name: 'Development B', online: false, projects: [{ id: 'project', name: 'Project B' }] }] });
    controller.setVisible(true); await controller.refresh(); await settle();
  }
  t.after(() => controller.setVisible(false));
  const $ = (id: string) => { const item = document.getElementById(id); assert.ok(item, id); return item as Element; };
  const key = (id: string) => { const item = body.querySelector(`[data-ws-key="${id}"]`); assert.ok(item, id); return item; };
  const fill = async (id: string, value: string) => { $(id).value = value; await $(id).emit('input'); };
  return { $, key, fill, controller, shellController, location, works, handlers, calls, notifications, server, runtime, timers, document, fullNavigations, managementVisibility, scopeFormRequests,
    hashchange: async (value: string) => { location.hash = value; await settle(); },
    visibility: async (hidden: boolean) => { document.hidden = hidden; for (const listener of listeners.get('visibilitychange') ?? []) await listener(); await settle(); } };
}

test('workspace overview reads real works and plan progress before there are artifacts', async t => {
  const owner = work({ title: '<img src=x onerror=alert(1)>', goal: 'A persisted goal' });
  const h = await harness(t, [owner]);
  assert.equal(h.$('wsOverview').hidden, false); assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 1);
  assert.ok(h.$('wsWorkList').textContent.includes(owner.title)); assert.equal(h.$('wsWorkList').querySelectorAll('img').length, 0);
  await h.key(`open:${owner.id}`).click(); await settle();
  assert.equal(h.$('wsDetail').hidden, false); assert.equal(h.$('wsTitle').textContent, owner.title);
  assert.equal(h.$('wsBeforeArtifact').hidden, false); assert.equal(h.$('wsArtifactPanel').hidden, true);
  assert.ok(h.$('wsSavedPlan').textContent.includes(owner.plan)); assert.equal(h.$('wsContextDrawer').open, false); assert.match(h.$('wsAcceptanceCount').textContent, /0 \/ 2/);
  assert.equal(h.$('wsArtifactContent').querySelectorAll('iframe').length, 0);
  assert.ok(h.calls.every(call => !call.url.includes('/runtime/sessions')));
});

test('artifact snapshots stay isolated, old evidence cannot complete a revision, and refresh does not reload the frame', async t => {
  const owner = completed(), old = owner.artifacts[0];
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const frame = h.$('wsArtifactContent').querySelector('iframe'); assert.ok(frame);
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts'); assert.doesNotMatch(frame.getAttribute('sandbox')!, /same-origin|forms|popups|top-navigation/);
  assert.equal((frame as any).src, artifactContentUrl(owner.id, old.id));
  assert.equal(h.$('wsState').textContent, '本轮已验证完成');
  owner.revision = 2; owner.status = 'running'; owner.updatedAt = 400; owner.tasks[0].status = 'running'; owner.revisions.push({ number: 2, request: 'Support Windows。', source: 'mcp:other', createdAt: 400 });
  await h.controller.refresh();
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame);
  assert.match(h.$('wsRevisionNotice').textContent, /第 1 版成果.*第 2 版要求/);
  assert.doesNotMatch(h.$('wsRevisionNotice').textContent, /[。.!！?？]{2}/u); assert.equal(owner.revisions.at(-1).request, 'Support Windows。');
  assert.match(h.$('wsArtifactVerification').textContent, /新要求待验证/);
  assert.match(h.$('wsAcceptanceCount').textContent, /0 \/ 2/);
  const next = artifact(owner, { title: 'Windows guide', createdAt: 500 }); owner.artifacts.push(next); owner.updatedAt = 500;
  await h.controller.refresh(); assert.notEqual(h.$('wsArtifactContent').querySelector('iframe'), frame);
  h.$('wsArtifactSelect').value = old.id; await h.$('wsArtifactSelect').emit('change');
  const pinned = h.$('wsArtifactContent').querySelector('iframe'); await h.controller.refresh();
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), pinned); assert.equal(h.$('wsArtifactSelect').value, old.id);
});

test('opt-in artifact selection captures a visible region, supports keyboard and leaves the sandbox untouched', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const frame = h.$('wsArtifactContent').querySelector('iframe'); assert.ok(frame);
  assert.equal(h.$('wsArtifactContent').querySelector('#wsSelectionOverlay'), undefined);
  await h.$('wsSelectLocation').click();
  const overlay = h.$('wsSelectionOverlay'); assert.equal(h.document.activeElement, overlay); assert.equal(h.$('wsSelectLocation').getAttribute('aria-pressed'), 'true');
  await overlay.emit('pointerdown', { clientX: 220, clientY: 340, pointerId: 1, button: 0 });
  await overlay.emit('pointermove', { clientX: 420, clientY: 490, pointerId: 1 });
  await overlay.emit('pointerup', { clientX: 420, clientY: 490, pointerId: 1 });
  assert.equal(h.$('wsArtifactContent').querySelector('#wsSelectionOverlay'), undefined);
  assert.ok(h.$('wsArtifactContent').querySelector('#wsSelectionMarker'));
  assert.match(h.$('wsRevisionLocation').value, /x=0\.2500, y=0\.5000.*宽=0\.2500, 高=0\.2500.*800 × 600 px/);
  assert.equal(h.$('wsRevisionPanel').hidden, false); assert.equal(h.document.activeElement, h.$('wsRevisionText'));
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  await h.$('wsSelectLocation').click(); await h.$('wsSelectionOverlay').emit('keydown', { key: 'ArrowRight' }); await h.$('wsSelectionOverlay').emit('keydown', { key: 'Enter' });
  assert.match(h.$('wsRevisionLocation').value, /x=0\.5500, y=0\.5000/);
  await h.$('wsSelectLocation').click(); await h.$('wsSelectionOverlay').emit('keydown', { key: 'Escape' });
  assert.equal(h.$('wsArtifactContent').querySelector('#wsSelectionOverlay'), undefined); assert.equal(h.document.activeElement, h.$('wsSelectLocation'));
  await h.$('wsSelectLocation').click();
  const second = artifact(owner, { title: 'Next artifact', createdAt: 500 }); owner.artifacts.push(second); owner.updatedAt = 500; await h.controller.refresh();
  assert.ok(h.$('wsArtifactContent').querySelector('#wsSelectionMarker'), 'editing pins the visible artifact even when a new result arrives');
  h.$('wsArtifactSelect').value = second.id; await h.$('wsArtifactSelect').emit('change');
  assert.equal(h.$('wsArtifactContent').querySelector('#wsSelectionOverlay'), undefined); assert.equal(h.$('wsArtifactContent').querySelector('#wsSelectionMarker'), undefined);
});

test('creation and scope switching preserve separate structured drafts through refresh', async t => {
  const h = await harness(t, []); await h.$('wsNew').click();
  await h.fill('wsGoal', 'Goal A'); await h.$('wsStartForm').emit('submit'); await h.fill('wsPlan', 'Plan A'); await h.fill('wsAcceptance', 'Check A'); h.$('wsPlan').focus();
  await h.controller.refresh(); assert.equal(h.$('wsGoal').value, 'Goal A'); assert.equal(h.document.activeElement, h.$('wsPlan'));
  h.$('wsStartScope').value = scopeB; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(h.$('wsGoal').value, ''); await h.fill('wsGoal', 'Goal B'); await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Check B');
  h.$('wsStartScope').value = scopeA; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(h.$('wsGoal').value, 'Goal A'); assert.equal(h.$('wsPlan').value, 'Plan A');
  await h.$('wsStartForm').emit('submit'); await settle();
  const call = h.calls.find(call => call.url === '/api/workspaces' && call.payload); assert.ok(call);
  assert.equal(call.payload.scopeKey, scopeA); assert.equal(call.payload.goal, 'Goal A'); assert.ok(call.payload.requestKey);
  assert.equal(workCreateSchema.safeParse(call.payload).success, true); assert.equal(h.$('wsDetail').hidden, false);
});

test('project queue priority is an operator-only creation option, scoped to each project draft', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Monthly report'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Report covers every month');
  const priority = h.$('wsStartPriority');
  assert.equal(priority.value, 'normal'); priority.value = 'background'; await priority.emit('change');
  h.$('wsStartScope').value = scopeB; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(priority.value, 'normal');
  h.$('wsStartScope').value = scopeA; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(priority.value, 'background');
  h.handlers.set('/api/workspaces', (body: any) => {
    if (!body) return { ...h.server, works: [] };
    const { priority, ...input } = body;
    const owner = work({ ...workCreateSchema.parse(input), id: randomUUID(), queue: { priority, version: 1, position: 1, waiting: 1 } });
    h.works.set(owner.id, owner); return { work: structuredClone(owner) };
  });
  await h.$('wsStartForm').emit('submit'); await settle();
  const payload = h.calls.find(call => call.payload).payload;
  assert.equal(payload.priority, 'background'); assert.equal(workCreateSchema.safeParse(payload).success, false);
  assert.match(h.$('wsStageStatus').textContent, /后台.*第 1 位/);
  assert.throws(() => workspaceCreateInput({ scopeKey: scopeA, goal: 'A', acceptanceCriteria: 'B', priority: 'admin' }), /优先级/);
});

test('project queue explains saturation, retains guarded retries and rejects stale priority edits', async t => {
  const owner = work({ queue: { version: 0, priority: 'normal', position: 2, waiting: 3, busy: true,
    capacity: { reason: 'device', deviceUsed: 4, deviceLimit: 4, used: 7, limit: 16, hourlyUsed: 6, hourlyLimit: 12 } } });
  const h = await harness(t, [owner]);
  assert.match(h.$('wsOverviewTitle').textContent, /0 项执行中，1 项排队中/);
  assert.match(h.$('wsWorkList').textContent, /标准.*第 2 位.*设备已满/);
  await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsStageStatus').click();
  const panel = h.$('wsQueue'), select = h.$('wsPriority'), form = h.$('wsPriorityForm');
  assert.equal(panel.hidden, false); panel.open = true;
  assert.match(h.$('wsQueueCapacity').textContent, /排队 3 项.*设备并发 4\/4.*服务端并发 7\/16.*本小时执行 6\/12/);
  const url = `/api/workspaces/${owner.id}/priority`;
  let attempts = 0;
  h.handlers.set(url, (body: any) => {
    if (++attempts === 1) throw new Error('Response lost');
    Object.assign(owner.queue, { priority: body.priority, version: 1, position: 1 });
    owner.updatedAt++; return { work: structuredClone(owner), inserted: false };
  });
  select.value = 'high'; await select.emit('change'); await form.emit('submit');
  await h.controller.refresh(); assert.equal(select.value, 'high'); assert.equal(panel.open, true);
  await form.emit('submit'); await settle();
  const posts = h.calls.filter(call => call.payload);
  assert.equal(posts.length, 2); assert.equal(posts[0].url, url); assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(posts[0].payload, { requestKey: posts[0].payload.requestKey, expectedRevision: 1, expectedVersion: 0, priority: 'high' });
  assert.match(h.$('wsQueueSummary').textContent, /优先.*第 1 位/);
  select.value = 'background'; await select.emit('change');
  Object.assign(owner.queue, { priority: 'normal', version: 2 });
  Object.assign(owner.queue.capacity, { reason: 'hourly', hourlyUsed: 12, resetsAt: Date.now() + 3600000 });
  owner.updatedAt++; await h.controller.refresh();
  assert.equal(select.value, 'normal'); assert.equal(h.$('wsPrioritySave').disabled, true);
  assert.match(h.$('wsPriorityStatus').textContent, /其他入口/);
  assert.match(h.$('wsQueueSummary').textContent, /本小时额度已用完/);
  assert.match(h.$('wsQueueCapacity').textContent, /额度重置/);
  await form.emit('submit'); assert.equal(h.calls.filter(call => call.payload).length, 2);
  delete owner.queue; owner.updatedAt++; await h.controller.refresh();
  assert.equal(panel.hidden, true);
});

test('project queue sorts the active filter by current execution then wait order, not last edit time', async t => {
  const owner = (title: string, updatedAt: number, position?: number) => work({ title, updatedAt,
    queue: { priority: 'normal', version: 0, running: !position, position, waiting: 2 } });
  const h = await harness(t, [owner('Later', 300, 2), owner('Next', 200, 1), owner('Current', 100)]);
  await h.key('filter:active').click();
  assert.match(h.$('wsListStatus').textContent, /按项目队列排列/);
  assert.deepEqual(h.$('wsWorkList').querySelectorAll('h3').map(item => item.textContent), ['Current', 'Next', 'Later']);
});

test('project lessons are opt-in per draft and cannot be enabled without an exact check', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Update guide'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Guide exists');
  const use = h.$('wsUseLessons');
  assert.equal(use.checked, false);
  use.checked = true; await use.emit('change');
  await h.$('wsStartForm').emit('submit');
  assert.match(h.$('wsStartStatus').textContent, /指定文件或准确命令/);
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.$('wsStartScope').value = scopeB; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(use.checked, false);
  h.$('wsStartScope').value = scopeA; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(use.checked, true);
  const host = h.$('wsStartChecks'), mode = host.querySelector('select')!;
  mode.value = 'artifact'; await mode.emit('change');
  const target = host.querySelector('input')!; target.value = 'guide.html'; await target.emit('input');
  h.handlers.set('/api/workspaces', (payload: any) => {
    if (!payload) return { ...h.server, works: [] };
    const { useProjectLessons, ...input } = payload;
    const result = work({ ...workCreateSchema.parse(input), id: randomUUID() });
    h.works.set(result.id, result); return { work: result, inserted: true };
  });
  await h.$('wsStartForm').emit('submit'); await settle();
  const { payload } = h.calls.find(call => call.payload);
  assert.equal(payload.useProjectLessons, true);
  assert.equal(payload.acceptanceConditions[0].artifactPath, 'guide.html');
  assert.equal(workCreateSchema.safeParse(payload).success, false, 'this switch is not accepted by the public MCP schema');
  await h.$('wsBack').click(); await settle(); await h.$('wsNew').click();
  assert.equal(use.checked, false);
});

test('project lessons use a verified check, preserve ambiguous saves and clear stale content when access changes', async t => {
  const owner = completed(), other = work({ scopeKey: scopeB });
  owner.delivery.runId = randomUUID(); owner.acceptanceConditions[1].artifactPath = 'guide.html';
  const h = await harness(t, [owner, other]), url = `/api/workspaces/${owner.id}`;
  const projectLessons = { enabled: false, eligible: ['guide'], entries: [] as any[] };
  h.handlers.set(url, () => structuredClone({ work: owner, projectLessons }));
  await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsArtifactVerification').click();
  const panel = h.$('wsProjectLessons'), form = h.$('wsLessonForm');
  assert.equal(panel.hidden, false); assert.equal(form.hidden, false);
  assert.deepEqual(h.$('wsLessonCheck').options.map(option => option.value), ['guide']);
  panel.open = true;
  const note = 'Use <b>UTF-8</b> for the guide.';
  await h.fill('wsLessonNote', '中'.repeat(401)); await form.emit('submit');
  assert.match(h.$('wsLessonStatus').textContent, /1200/);
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.$('wsLessonKind').value = 'repair'; await h.$('wsLessonKind').emit('change');
  await h.fill('wsLessonNote', note); h.$('wsLessonNote').focus();
  await h.controller.refresh();
  assert.equal(h.$('wsLessonNote').value, note); assert.equal(h.document.activeElement, h.$('wsLessonNote'));
  const saves: any[] = [];
  h.handlers.set(`${url}/lessons`, (payload: any) => {
    saves.push(structuredClone(payload));
    if (saves.length === 1) {
      projectLessons.entries.push({ ...payload, id: payload.requestKey, sourceId: owner.id, sourceTitle: owner.title, revision: 1, expiresAt: Date.now() + 86400000 });
      throw new Error('Response lost');
    }
    return { id: payload.requestKey, inserted: false, active: true };
  });
  await form.emit('submit'); assert.equal(h.$('wsLessonNote').value, note);
  await h.controller.refresh(); await form.emit('submit');
  assert.equal(saves.length, 2); assert.deepEqual(saves[0], saves[1]);
  const id = saves[0].requestKey;
  assert.deepEqual(saves[0], { requestKey: id, expectedRevision: 1, deliveryRunId: owner.delivery.runId, conditionId: 'guide', kind: 'repair', note });
  assert.equal(h.$('wsLessonNote').value, ''); assert.equal(panel.open, true);
  assert.ok(h.$('wsLessonList').textContent.includes(note)); assert.equal(h.$('wsLessonList').querySelector('b'), undefined);
  await h.fill('wsLessonNote', 'Another draft');
  await h.controller.openWorkspace(other.id, scopeB);
  assert.equal(panel.hidden, true); assert.equal(h.$('wsLessonList').textContent, ''); assert.equal(h.$('wsLessonNote').value, '');
  await h.controller.openWorkspace(owner.id, scopeA);
  assert.equal(h.$('wsLessonNote').value, 'Another draft');
  h.handlers.set(`${url}/lessons/${id}/revoke`, () => { projectLessons.entries = []; return { id, active: false }; });
  await h.key(`lesson-revoke:${id}`).click(); await settle();
  assert.equal(h.$('wsLessonList').textContent, ''); assert.match(h.$('wsLessonStatus').textContent, /停止引用/);
  assert.equal(h.$('wsLessonNote').value, 'Another draft');
  h.handlers.set(url, () => ({ work: structuredClone(owner) }));
  await h.controller.refresh(); assert.equal(panel.hidden, true); assert.equal(h.$('wsLessonNote').value, '');
});

test('project lessons link back to their source and require a choice when several final checks passed', async t => {
  const source = completed(), target = completed(), id = randomUUID(), h = await harness(t, [source, target]);
  target.delivery.runId = randomUUID();
  const entry = { id, note: 'Read the guide as UTF-8.', kind: 'project', conditionId: 'guide', sourceId: source.id,
    sourceTitle: source.title, revision: 1, expiresAt: Date.now() + 86400000, selected: true };
  h.handlers.set(`/api/workspaces/${target.id}`, () => ({ work: structuredClone(target),
    projectLessons: { enabled: true, entries: [entry], eligible: ['checks', 'guide'] } }));
  await h.controller.openWorkspace(target.id, scopeA);
  assert.match(h.$('wsLessonsTitle').textContent, /本次匹配 1 条/);
  assert.equal(h.$('wsLessonCheck').value, '');
  await h.fill('wsLessonNote', 'Updated procedure'); await h.$('wsLessonForm').emit('submit');
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.$('wsLessonCheck').value = 'guide'; await h.$('wsLessonCheck').emit('change');
  await h.key(`lesson-source:${id}`).click();
  assert.ok(h.location.search.includes(source.id)); assert.equal(h.$('wsLessonNote').value, '');
  await h.controller.openWorkspace(target.id, scopeA);
  assert.equal(h.$('wsLessonCheck').value, 'guide'); assert.equal(h.$('wsLessonNote').value, 'Updated procedure');
});

test('creation execution settings stay with their project and reset dependent choices when the engine changes', async t => {
  const h = await harness(t, []);
  const choose = async (id: string, value: string) => { h.$(id).value = value; await h.$(id).emit('change'); };
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Goal A'); await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Check A');
  assert.equal(h.$('wsStartHarness').value, ''); assert.equal(h.$('wsStartModel').value, ''); assert.equal(h.$('wsStartThinking').value, '');
  assert.equal(h.$('wsStartModel').disabled, true); assert.match(h.$('wsStartHarness').options[0].textContent, /项目默认.*Codex/);
  await choose('wsStartHarness', 'pi'); await choose('wsStartModel', 'same-model'); await choose('wsStartThinking', 'high');
  assert.deepEqual(h.$('wsStartModel').options.map(item => item.value), ['', 'same-model', 'provider/no-thinking']);
  assert.equal(h.$('wsStartModel').querySelectorAll('script').length, 0); assert.match(h.$('wsStartModel').textContent, /Pi <script>literal label<\/script>/);
  h.$('wsAllowFileWrites').checked = true; await h.$('wsAllowFileWrites').emit('change'); h.$('wsStartModel').focus();
  await h.controller.refresh(); assert.equal(h.$('wsStartThinking').value, 'high'); assert.equal(h.document.activeElement, h.$('wsStartModel'));
  await choose('wsStartScope', scopeB); await settle(); assert.equal(h.$('wsStartHarness').value, ''); assert.equal(h.$('wsGoal').value, '');
  await h.fill('wsGoal', 'Goal B'); await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Check B'); await choose('wsStartHarness', 'pi');
  assert.deepEqual(h.$('wsStartModel').options.map(item => item.value), ['', 'remote/model']); await choose('wsStartModel', 'remote/model'); await choose('wsStartThinking', 'medium');
  await choose('wsStartScope', scopeA); await settle();
  assert.equal(h.$('wsGoal').value, 'Goal A'); assert.equal(h.$('wsStartHarness').value, 'pi'); assert.equal(h.$('wsStartModel').value, 'same-model'); assert.equal(h.$('wsStartThinking').value, 'high'); assert.equal(h.$('wsAllowFileWrites').checked, true);
  await choose('wsStartHarness', 'claude'); assert.equal(h.$('wsStartModel').value, ''); assert.equal(h.$('wsStartThinking').value, '');
  await choose('wsStartModel', 'same-model'); assert.equal(h.$('wsStartThinking').disabled, true);
  await choose('wsStartHarness', 'pi'); assert.equal(h.$('wsStartModel').value, ''); await choose('wsStartModel', 'same-model'); await choose('wsStartThinking', 'low');
  await h.$('wsStartForm').emit('submit'); await settle();
  const posted = h.calls.find(call => call.url === '/api/workspaces' && call.payload), preferences = workCreateSchema.parse(posted.payload).preferences;
  assert.equal(preferences.preferredHarness, 'pi'); assert.equal(preferences.model, 'same-model'); assert.equal(preferences.thinking, 'low'); assert.equal(preferences.automation.allowFileWrites, true);
  assert.match(h.$('wsExecutionSummary').textContent, /Pi.*same-model.*低/);
  assert.ok(h.calls.every(call => call.url !== '/api/runtime/events' && !call.url.includes('/runtime/sessions')));
});

test('capability changes clear unsupported execution drafts and missing reports use only CLI defaults', async t => {
  const h = await harness(t, []);
  const choose = async (id: string, value: string) => { h.$(id).value = value; await h.$(id).emit('change'); };
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Preserve the plan'); await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Check');
  await choose('wsStartHarness', 'pi'); await choose('wsStartModel', 'same-model'); await choose('wsStartThinking', 'high');
  h.runtime.scopeEngines[0].models.find((item: any) => item.harness === 'pi' && item.id === 'same-model').thinking = ['low']; await h.controller.refresh();
  assert.equal(h.$('wsStartModel').value, 'same-model'); assert.equal(h.$('wsStartThinking').value, ''); assert.deepEqual(h.$('wsStartThinking').options.map(item => item.value), ['', 'low']);
  assert.match(h.$('wsStartExecutionNote').textContent, /未上报原选择/);
  h.runtime.scopeEngines[0].harnesses = ['claude']; await h.controller.refresh();
  assert.equal(h.$('wsStartHarness').value, ''); assert.equal(h.$('wsStartModel').value, ''); assert.equal(h.$('wsStartThinking').value, '');
  assert.deepEqual(h.$('wsStartHarness').options.map(item => item.value), ['', 'claude']);
  h.runtime.scopeEngines = structuredClone(executionReports); await h.controller.refresh();
  assert.equal(h.$('wsStartHarness').value, ''); assert.equal(h.$('wsStartModel').value, '', 'restoring a report cannot revive a stale engine selection');
  await choose('wsStartHarness', 'pi'); await choose('wsStartModel', 'same-model');
  h.handlers.set('/api/runtime/state', () => { throw new Error('No capability report'); }); await h.controller.refresh();
  assert.equal(h.$('wsStartHarness').value, 'pi'); assert.equal(h.$('wsStartModel').value, 'same-model');
  assert.equal(h.$('wsStartSubmit').disabled, true);
  assert.match(h.$('wsStartExecutionNote').textContent, /暂时无法读取.*保留选择与草稿/); assert.equal(h.$('wsGoal').value, 'Preserve the plan');
  await h.$('wsStartForm').emit('submit'); assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.handlers.delete('/api/runtime/state'); await h.controller.refresh();
  assert.equal(h.$('wsStartHarness').value, 'pi'); assert.equal(h.$('wsStartModel').value, 'same-model'); assert.equal(h.$('wsStartSubmit').disabled, false);
  delete h.runtime.scopeEngines; await h.controller.refresh();
  assert.equal(h.$('wsStartHarness').value, ''); assert.equal(h.$('wsStartModel').options.length, 1); assert.match(h.$('wsStartExecutionNote').textContent, /尚未上报/);
  await h.$('wsStartForm').emit('submit'); await settle();
  const posted = h.calls.find(call => call.url === '/api/workspaces' && call.payload);
  assert.equal(Object.hasOwn(posted.payload.preferences, 'preferredHarness'), false); assert.equal(Object.hasOwn(posted.payload.preferences, 'model'), false); assert.equal(Object.hasOwn(posted.payload.preferences, 'thinking'), false);
});

test('temporary execution report failures preserve edited and saved work preferences until a successful reread', async t => {
  const owner = completed(); owner.preferences = { ...owner.preferences, preferredHarness: 'pi', model: 'same-model', thinking: 'low' };
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  h.$('wsPreferencesThinking').value = 'high'; await h.$('wsPreferencesThinking').emit('change');
  h.handlers.set('/api/runtime/state', () => { throw Object.assign(new Error('Temporary capability outage'), { status: 503 }); });
  await h.controller.refresh();
  assert.equal(h.$('wsPreferencesHarness').value, 'pi'); assert.equal(h.$('wsPreferencesModel').value, 'same-model'); assert.equal(h.$('wsPreferencesThinking').value, 'high');
  assert.equal(h.$('wsPreferencesSubmit').disabled, true); assert.equal(h.$('wsPreferencesReset').disabled, true);
  await h.$('wsPreferencesForm').emit('submit'); assert.equal(h.calls.filter(call => call.payload).length, 0);
  assert.equal(owner.preferences.thinking, 'low');
  h.handlers.delete('/api/runtime/state'); await h.controller.refresh();
  assert.equal(h.$('wsPreferencesThinking').value, 'high'); assert.equal(h.$('wsPreferencesSubmit').disabled, false);
  const route = `/api/workspaces/${owner.id}/revisions`;
  h.handlers.set(route, (payload: any) => { owner.revision++; owner.updatedAt += 10; owner.preferences = payload.preferences; return { work: structuredClone(owner), inserted: true }; });
  await h.$('wsPreferencesForm').emit('submit'); await settle();
  const saved = h.calls.find(call => call.url === route && call.payload).payload.preferences;
  assert.equal(saved.preferredHarness, 'pi'); assert.equal(saved.model, 'same-model'); assert.equal(saved.thinking, 'high');
});

test('detail execution settings create one guarded work revision and retain automation, allowances and a requirement draft', async t => {
  const owner = completed(); owner.preferences = { allowedHarnesses: ['claude'], preferredHarness: 'claude', model: 'same-model', automation: { allowFileWrites: true, allowDeclaredChecks: true }, maxRuns: 29, maxWallTimeMs: 700000, maxConcurrentTasks: 3 };
  const h = await harness(t, [owner]), choose = async (id: string, value: string) => { h.$(id).value = value; await h.$(id).emit('change'); };
  await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsReviseArtifact').click(); await h.fill('wsRevisionText', 'Keep this requirement draft');
  const frame = h.$('wsArtifactContent').querySelector('iframe'); await h.$('wsOpenContext').click(); h.$('wsExecutionSettings').open = true;
  assert.equal(h.$('wsPreferencesHarness').value, 'claude'); assert.equal(h.$('wsPreferencesModel').value, 'same-model'); assert.equal(h.$('wsPreferencesSubmit').disabled, true);
  await choose('wsPreferencesHarness', 'pi'); await choose('wsPreferencesModel', 'same-model'); await choose('wsPreferencesThinking', 'high'); h.$('wsPreferencesModel').focus(); await h.controller.refresh();
  assert.equal(h.document.activeElement, h.$('wsPreferencesModel')); assert.equal(h.$('wsPreferencesThinking').value, 'high');
  const route = `/api/workspaces/${owner.id}/revisions`, pending = deferred(); let sent: any;
  h.handlers.set(route, (payload: any) => { sent = workRevisionSchema.parse(payload); return pending.promise; });
  const saving = h.$('wsPreferencesForm').emit('submit'); await settle(); await h.$('wsPreferencesForm').emit('submit');
  const posts = h.calls.filter(call => call.url === route && call.payload); assert.equal(posts.length, 1); assert.equal(sent.expectedRevision, 1); assert.ok(sent.requestKey);
  assert.equal(h.$('wsPreferencesSubmit').disabled, true); assert.equal(h.$('wsRevisionSubmit').disabled, true);
  assert.deepEqual(sent.preferences.automation, owner.preferences.automation); assert.deepEqual(sent.preferences.allowedHarnesses, ['claude', 'pi']); assert.equal(sent.preferences.maxRuns, 29); assert.equal(sent.preferences.maxWallTimeMs, 700000); assert.equal(sent.preferences.maxConcurrentTasks, 3);
  owner.revision = 2; owner.updatedAt = 600; owner.preferences = sent.preferences; pending.resolve({ work: structuredClone(owner), inserted: true }); await saving; await settle();
  assert.equal(h.$('wsRevisionText').value, 'Keep this requirement draft'); assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); assert.equal(h.$('wsContextDrawer').open, true);
  assert.match(h.$('wsExecutionSummary').textContent, /Pi.*same-model.*高/); assert.match(h.$('wsDetailStatus').textContent, /第 2 版/);
  await h.$('wsPreferencesReset').click();
  h.handlers.set(route, (payload: any) => { workRevisionSchema.parse(payload); owner.revision = 3; owner.updatedAt = 700; owner.preferences = payload.preferences; return { work: structuredClone(owner), inserted: true }; });
  await h.$('wsPreferencesForm').emit('submit'); await settle();
  const last = h.calls.filter(call => call.url === route && call.payload).at(-1).payload;
  assert.equal(last.expectedRevision, 2); assert.equal(Object.hasOwn(last.preferences, 'preferredHarness'), false); assert.equal(Object.hasOwn(last.preferences, 'model'), false); assert.equal(Object.hasOwn(last.preferences, 'thinking'), false);
  assert.deepEqual(last.preferences.automation, { allowFileWrites: true, allowDeclaredChecks: true }); assert.equal(last.preferences.maxRuns, 29); assert.equal(h.$('wsRevisionText').value, 'Keep this requirement draft');
  assert.ok(h.calls.every(call => call.url !== '/api/runtime/events' && !call.url.includes('/runtime/sessions')));
});

test('safe failover is opt-in on capable adaptive projects, is cleared by pins and survives ambiguous creation', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Create a report'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Check the report');
  const pick = h.$('wsStartHarness'), box = h.$('wsStartFailover');
  assert.ok(box.closest('label')!.hidden); assert.equal(box.checked, false);
  pick.value = '__adaptive'; await pick.emit('change'); assert.equal(box.disabled, true);
  h.runtime.scopeEngines[0].failoverAvailable = true; await h.controller.refresh();
  assert.equal(box.disabled, false); assert.equal(box.closest('label')!.hidden, false);
  box.checked = true; await box.emit('change');
  assert.match(h.$('wsStartFailoverHint').textContent, /执行额度.*不会重试写入/);
  pick.value = 'pi'; await pick.emit('change'); assert.equal(box.checked, false);
  pick.value = '__adaptive'; await pick.emit('change'); assert.equal(box.checked, false);
  box.checked = true; await box.emit('change');
  h.runtime.scopeEngines[0].failoverAvailable = false; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit'); assert.equal(box.checked, true);
  assert.match(h.$('wsStartStatus').textContent, /故障切换暂不可用/); assert.equal(h.calls.some(call => call.payload), false);
  h.runtime.scopeEngines[0].failoverAvailable = true; await h.controller.refresh();
  let accepted: any;
  h.handlers.set('/api/workspaces', (body: any) => {
    if (!body) return { ...h.server, works: [...h.works.values()] };
    if (!accepted) {
      accepted = work({ ...workCreateSchema.parse(body), id: randomUUID() });
      h.works.set(accepted.id, accepted); throw new Error('lost response');
    }
    return { work: accepted, inserted: false };
  });
  await h.$('wsStartForm').emit('submit'); await h.$('wsStartForm').emit('submit'); await settle();
  const posts = h.calls.filter(call => call.payload);
  assert.equal(posts.length, 2); assert.deepEqual(posts[0], posts[1]);
  assert.equal(posts[0].payload.preferences.failover, true); assert.equal(h.$('wsPreferencesFailover').checked, true);
  assert.match(h.$('wsExecutionSummary').textContent, /允许安全故障切换/);
  const route = `/api/workspaces/${accepted.id}/revisions`;
  h.handlers.set(route, (body: any) => {
    accepted.preferences = workRevisionSchema.parse(body).preferences; accepted.preferencesVersion = 1;
    return { work: structuredClone(accepted) };
  });
  h.$('wsPreferencesFailover').checked = false; await h.$('wsPreferencesFailover').emit('change');
  await h.$('wsPreferencesForm').emit('submit');
  assert.equal(accepted.preferences.failover, undefined); assert.equal(accepted.preferences.routing, 'adaptive');
});

test('collaboration explains the safe replacement without inventing inspection or provider usage', async t => {
  const owner = work(), h = await harness(t, [owner]);
  const failover = { from: 'codex', to: 'pi', safety: 'not_started', cause: 'engine_unavailable' };
  owner.tasks[0].route = { harness: 'pi', reason: 'failover' }; owner.tasks[0].failover = failover;
  const base = { workId: owner.id, revision: 1, taskId: 'guide', status: 'finished' };
  h.handlers.set(`/api/workspaces/${owner.id}`, () => ({ work: owner, observedAt: 8000, runs: [
    { ...base, eventId: randomUUID(), route: { harness: 'codex', reason: 'default' }, startedAt: 100, finishedAt: 400,
      outcome: 'failed', metrics: { kind: 'runner' }, diagnosis: { title: '引擎不可用', requiresInspection: false }, failover },
    { ...base, eventId: randomUUID(), route: owner.tasks[0].route, startedAt: 500, finishedAt: 3000, outcome: 'completed' },
  ] }));
  await h.controller.openWorkspace(owner.id, scopeA);
  assert.match(h.$('wsSavedPlan').textContent, /Codex → Pi.*未启动/);
  await h.$('wsStageStatus').click();
  assert.match(h.$('wsTimeline').textContent, /Codex → Pi.*未启动.*安全切换后的新会话/);
  assert.doesNotMatch(h.$('wsTimeline').textContent, /需要核对执行现场/);
});

test('adaptive engine selection is opt-in, limits providers and saves without another requirements revision', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Split the work'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Check result');
  const engine = h.$('wsStartHarness'); assert.equal(engine.value, '');
  engine.value = '__adaptive'; await engine.emit('change');
  assert.equal(engine.value, '__adaptive'); assert.match(h.$('wsStartExecutionNote').textContent, /不同引擎.*Codex.*Claude Code.*Pi/);
  assert.match(h.$('wsStartExecutionNote').textContent, /耗时与 Token/);
  assert.equal(h.$('wsStartModel').disabled, true);
  await h.$('wsStartForm').emit('submit'); await settle();
  const created = h.calls.find(call => call.url === '/api/workspaces' && call.payload).payload;
  assert.equal(created.preferences.routing, 'adaptive'); assert.equal(created.preferences.preferredHarness, undefined);
  assert.deepEqual(created.preferences.allowedHarnesses, ['codex', 'claude', 'pi']);
  const owner = [...h.works.values()][0]!;
  const route = `/api/workspaces/${owner.id}/revisions`;
  h.handlers.set(route, (payload: any) => {
    assert.deepEqual(payload.preferencesOnly, { expectedVersion: 0 });
    assert.equal(payload.expectedRevision, 1); assert.equal(payload.preferences.routing, undefined);
    owner.preferences = payload.preferences; owner.preferencesVersion = 1; owner.updatedAt = 700;
    return { work: structuredClone(owner), inserted: true };
  });
  const pick = h.$('wsPreferencesHarness'); assert.equal(pick.value, '__adaptive');
  pick.value = 'pi'; await pick.emit('change'); await h.$('wsPreferencesForm').emit('submit'); await settle();
  assert.match(h.$('wsDetailStatus').textContent, /不会触发重新执行/);
  assert.equal(h.$('wsPreferencesHarness').value, 'pi');
  assert.equal(h.calls.filter(item => item.url === route).length, 1);
});

test('targeted revision drafts reject changes to the underlying graph and retries replay an identical target set', async t => {
  const owner = completed();
  owner.tasks.unshift({ id: 'data', title: 'Data', status: 'verified', writePaths: ['src/data'] });
  owner.incrementalCandidates = ['data', 'guide'];
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsReviseArtifact').click();
  assert.equal(h.$('wsRevisionScope').hidden, false);
  const pick = h.$('wsRevisionModules').querySelectorAll('input')[1]!;
  pick.checked = true; await pick.emit('change'); await h.fill('wsRevisionText', 'Edit guide only');
  await h.fill('wsRevisionAcceptance', 'Extra requirement'); await h.$('wsRevisionForm').emit('submit');
  assert.match(h.$('wsRevisionStatus').textContent, /清除指定模块/);
  await h.fill('wsRevisionAcceptance', '');
  const route = `/api/workspaces/${owner.id}/revisions`; let attempts = 0;
  h.handlers.set(route, (payload: any) => {
    assert.deepEqual([...payload.affectedTaskIds], ['guide']);
    if (++attempts === 1) { owner.revision = 2; owner.updatedAt = 800; owner.incrementalCandidates = undefined; throw new Error('Response lost'); }
    return { work: structuredClone(owner), inserted: false };
  });
  await h.$('wsRevisionForm').emit('submit'); assert.equal(attempts, 1, h.$('wsRevisionStatus').textContent);
  await h.controller.refresh(); await settle();
  assert.match(h.$('wsRevisionScopeTitle').textContent, /要求已变化/);
  await h.$('wsRevisionForm').emit('submit'); await settle();
  const posts = h.calls.filter(item => item.url === route);
  assert.equal(posts.length, 2); assert.deepEqual(posts[0].payload, posts[1].payload);
  assert.throws(() => workspaceRevisionInput({ text: 'Another change', affectedTaskIds: ['guide'], targetRevision: 1 }, owner), /要求版本已变化/);
});

test('reused modules require a matching prior base and fresh delivery evidence, with the engine reason visible', async t => {
  const owner = completed(), previous = { revision: 1, commitOid: 'f'.repeat(40), treeOid: 'e'.repeat(40), affectedTaskIds: ['guide'], reusedTaskIds: ['data'] };
  owner.revision = 2; owner.incremental = previous;
  owner.base = { manifest: { base: { commitOid: previous.commitOid } }, treeOid: previous.treeOid };
  owner.tasks[0].route = { harness: 'pi', reason: 'load', kind: 'implementation' };
  owner.tasks.unshift({ id: 'data', title: 'Data', status: 'reused' });
  owner.artifacts[0].revision = 2;
  assert.equal(workState(owner).complete, false);
  owner.evidence.forEach((item: any) => { item.revision = 2; });
  assert.equal(workState(owner).complete, true);
  assert.equal(workState({ ...owner, base: undefined }).complete, false);
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  assert.match(h.$('wsSavedPlan').textContent, /沿用 1 个模块/);
  assert.match(h.$('wsSavedPlan').textContent, /执行引擎：pi · 并行负载较低/);
});

test('plan and timeline explain frozen adaptive comparisons, without fabricating absent counters on old or resumed routes', async t => {
  const owner = completed();
  const candidates = [
    { harness: 'codex', passed: 3, attempts: 3, active: 0, measured: 3, medianMs: 3500, medianTokens: 2200 },
    { harness: 'pi', passed: 3, attempts: 3, active: 0, measured: 3, medianMs: 3600, medianTokens: 900 },
  ];
  const route = { harness: 'pi', kind: 'implementation', reason: 'tokens', selection: { by: 'tokens', candidates } };
  owner.tasks[0].route = route;
  owner.tasks[1].route = { harness: 'codex', kind: 'delivery', reason: 'independent',
    selection: { by: 'latency', candidates: [candidates[0], { ...candidates[1], medianMs: 8000 }] } };
  const h = await harness(t, [owner]);
  const attempt = { taskId: 'guide', workId: owner.id, revision: 1, eventId: randomUUID(), status: 'finished', startedAt: 1000, finishedAt: 9000,
    metrics: { kind: 'adapter', adapterMs: 6000, promptBytes: 3500, usage: { inputTokens: 401, outputTokens: 20 } }, route };
  h.handlers.set(`/api/workspaces/${owner.id}`, () => ({ work: structuredClone(owner), runs: [
    attempt, { ...attempt, eventId: randomUUID(), startedAt: 9100, finishedAt: 9500, route: { harness: 'pi', reason: 'resume' }, metrics: undefined },
  ] }));
  await h.controller.openWorkspace(owner.id, scopeA);
  assert.match(h.$('wsSavedPlan').textContent, /同类任务用量较低.*codex 2,200（3 次）.*pi 900（3 次）/);
  assert.match(h.$('wsSavedPlan').textContent, /独立核对.*耗时中位数.*3\.5 秒.*8\.0 秒/);
  await h.$('wsStageStatus').click();
  const attempts = h.$('wsTimeline').querySelectorAll('.ws-attempt');
  assert.match(attempts[0]!.textContent, /Token 中位数.*pi 900.*输入 401/);
  assert.match(attempts[1]!.textContent, /延续原会话.*未上报/);
  assert.doesNotMatch(attempts[1]!.textContent, /中位数/);
  candidates[1]!.medianTokens = -1;
  owner.updatedAt++;
  await h.controller.refresh();
  assert.doesNotMatch(h.$('wsSavedPlan').textContent, /Token 中位数|pi -1/);
});

test('execution preference conflicts retain the draft and merge the latest other preferences before retrying', async t => {
  const owner = work({ preferences: { allowedHarnesses: ['pi'], preferredHarness: 'pi', model: 'same-model', thinking: 'low', automation: { allowFileWrites: true, allowDeclaredChecks: false }, maxRuns: 12, maxWallTimeMs: 3600000 } });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  h.$('wsPreferencesThinking').value = 'high'; await h.$('wsPreferencesThinking').emit('change');
  const route = `/api/workspaces/${owner.id}/revisions`; let attempts = 0;
  h.handlers.set(route, (payload: any) => {
    workRevisionSchema.parse(payload);
    if (++attempts === 1) { owner.revision = 2; owner.updatedAt = 600; owner.preferences.automation = { allowFileWrites: false, allowDeclaredChecks: true }; owner.preferences.maxRuns = 41; throw Object.assign(new Error('A newer requirement'), { status: 409, code: 'revision_conflict' }); }
    owner.revision = 3; owner.updatedAt = 700; owner.preferences = payload.preferences; return { work: structuredClone(owner), inserted: true };
  });
  await h.$('wsPreferencesForm').emit('submit'); await settle();
  assert.equal(h.$('wsPreferencesThinking').value, 'high'); assert.match(h.$('wsPreferencesStatus').textContent, /草稿已保留/); assert.match(h.$('wsPreferencesRevision').textContent, /第 1 版.*第 2 版/);
  await h.$('wsPreferencesForm').emit('submit'); await settle();
  const posts = h.calls.filter(call => call.url === route && call.payload);
  assert.equal(posts.length, 2); assert.equal(posts[0].payload.expectedRevision, 1); assert.equal(posts[1].payload.expectedRevision, 2); assert.notEqual(posts[0].payload.requestKey, posts[1].payload.requestKey);
  assert.deepEqual(posts[1].payload.preferences.automation, { allowFileWrites: false, allowDeclaredChecks: true }); assert.equal(posts[1].payload.preferences.maxRuns, 41); assert.equal(posts[1].payload.preferences.thinking, 'high');
});

test('an ambiguous preference save retains its full original request across newer work and capability reports', async t => {
  const owner = work({ preferences: { allowedHarnesses: ['pi'], preferredHarness: 'pi', model: 'same-model', thinking: 'low', automation: { allowFileWrites: true, allowDeclaredChecks: false }, maxRuns: 12, maxWallTimeMs: 3600000 } });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  h.$('wsPreferencesThinking').value = 'high'; await h.$('wsPreferencesThinking').emit('change');
  const route = `/api/workspaces/${owner.id}/revisions`; let attempts = 0;
  h.handlers.set(route, (payload: any) => {
    if (++attempts === 1) { owner.revision = 2; owner.updatedAt = 600; owner.preferences = { ...payload.preferences, maxRuns: 44 }; throw new Error('Response lost after saving'); }
    return { work: structuredClone(owner), inserted: false };
  });
  await h.$('wsPreferencesForm').emit('submit'); assert.match(h.$('wsPreferencesStatus').textContent, /沿用原版本/);
  for (const thinking of ['low', 'high']) { h.$('wsPreferencesThinking').value = thinking; await h.$('wsPreferencesThinking').emit('change'); }
  h.runtime.scopeEngines = []; await h.controller.refresh();
  assert.equal(h.$('wsPreferencesHarness').value, ''); assert.equal(h.$('wsPreferencesModel').value, '');
  await h.$('wsPreferencesForm').emit('submit'); await settle();
  const posts = h.calls.filter(call => call.url === route && call.payload); assert.equal(posts.length, 2); assert.deepEqual(posts[0].payload, posts[1].payload);
  assert.equal(posts[1].payload.expectedRevision, 1); assert.equal(posts[1].payload.preferences.maxRuns, 12); assert.equal(posts[1].payload.preferences.preferredHarness, 'pi'); assert.equal(posts[1].payload.preferences.thinking, 'high');
});

test('an uncertain create retries the exact saved request instead of duplicating work', async t => {
  const h = await harness(t, []); await h.$('wsNew').click(); await h.fill('wsGoal', 'A goal'); await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Verified check');
  for (const [id, value] of [['wsStartHarness', 'pi'], ['wsStartModel', 'same-model'], ['wsStartThinking', 'high']]) { h.$(id!).value = value!; await h.$(id!).emit('change'); }
  let attempts = 0, accepted: any;
  h.handlers.set('/api/workspaces', (payload: any) => {
    if (!payload) return { ...h.server, works: [...h.works.values()] };
    if (++attempts === 1) { accepted = work({ ...payload, id: randomUUID() }); h.works.set(accepted.id, accepted); throw new Error('Connection lost after persistence'); }
    return { work: accepted, inserted: false };
  });
  await h.$('wsStartForm').emit('submit');
  assert.equal(h.$('wsGoal').value, 'A goal'); assert.equal(h.$('wsStartSubmit').disabled, false);
  h.runtime.scopeEngines = []; await h.controller.refresh(); assert.equal(h.$('wsStartHarness').value, ''); await h.$('wsStartForm').emit('submit'); await settle();
  const submissions = h.calls.filter(call => call.url === '/api/workspaces' && call.payload);
  assert.equal(submissions.length, 2); assert.deepEqual(submissions[0].payload, submissions[1].payload); assert.equal(h.works.size, 1); assert.equal(submissions[1].payload.preferences.thinking, 'high');
});

test('revision drafts survive an external update and conflicts, and the retry targets the current revision', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  await h.$('wsReviseArtifact').click(); await h.fill('wsRevisionText', 'Keep my change'); await h.fill('wsRevisionLocation', 'Windows setup'); h.$('wsRevisionText').focus();
  owner.revision = 2; owner.status = 'running'; owner.updatedAt = 600; owner.revisions.push({ number: 2, request: 'External change', source: 'mcp:test', createdAt: 600 });
  await h.controller.refresh();
  assert.equal(h.$('wsRevisionText').value, 'Keep my change'); assert.equal(h.document.activeElement, h.$('wsRevisionText')); assert.match(h.$('wsRevisionTarget').textContent, /第 2 版/);
  const route = `/api/workspaces/${owner.id}/revisions`; let attempts = 0;
  h.handlers.set(route, (payload: any) => {
    workRevisionSchema.parse(payload);
    if (++attempts === 1) { owner.revision = 3; owner.updatedAt = 700; throw Object.assign(new Error('Requirements changed'), { status: 409, code: 'revision_conflict' }); }
    const next = { ...structuredClone(owner), revision: 4, updatedAt: 800, status: 'running' }; h.works.set(owner.id, next); return { work: next, inserted: true };
  });
  await h.$('wsRevisionForm').emit('submit'); await settle();
  assert.equal(h.$('wsRevisionText').value, 'Keep my change'); assert.match(h.$('wsRevisionStatus').textContent, /草稿已保留/);
  await h.$('wsRevisionForm').emit('submit'); await settle();
  const posts = h.calls.filter(call => call.url === route && call.payload); assert.equal(posts[0].payload.expectedRevision, 2); assert.equal(posts[1].payload.expectedRevision, 3);
  assert.notEqual(posts[0].payload.requestKey, posts[1].payload.requestKey);
  assert.equal(posts[1].payload.locator.artifactId, owner.artifacts[0].id); assert.equal(posts[1].payload.locator.location, 'Windows setup');
  assert.equal(h.$('wsArtifactPanel').hidden, false); assert.equal(h.$('wsRevisionPanel').hidden, true);
});

test('a focused local decision keeps its answer across refresh and resolves through its own route', async t => {
  const owner = completed(); owner.status = 'blocked'; owner.tasks[0].status = 'blocked'; const question = decision(owner, { locator: { artifactId: owner.artifacts[0].id, location: 'Command examples' } }); owner.decisions = [question];
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  assert.equal(h.$('wsArtifactDecisions').querySelectorAll('[data-ws-decision]').length, 1); assert.equal(h.$('wsGeneralDecisions').querySelectorAll('[data-ws-decision]').length, 0);
  const answer = h.key(`decision-answer:${question.id}`); answer.value = '<script>literal answer</script>'; await answer.emit('input'); answer.focus();
  owner.updatedAt = 600; owner.history.push({ id: randomUUID(), text: 'Unrelated task advanced', at: 600, revision: 1, source: 'HomeAgent' });
  await h.controller.refresh(); assert.equal(h.key(`decision-answer:${question.id}`), answer); assert.equal(answer.value, '<script>literal answer</script>'); assert.equal(h.document.activeElement, answer);
  const route = `/api/workspaces/${owner.id}/decisions/${question.id}/resolve`;
  h.handlers.set(route, (payload: any) => { workDecisionAnswerSchema.parse(payload); owner.decisions[0].answer = payload.answer; owner.updatedAt = 700; return { work: structuredClone(owner), inserted: true }; });
  await answer.closest('form')!.emit('submit'); await settle();
  const sent = h.calls.find(call => call.url === route); assert.equal(sent.payload.answer, '<script>literal answer</script>'); assert.equal(sent.payload.expectedRevision, 1);
  assert.equal(h.$('wsArtifactDecisions').querySelectorAll('[data-ws-decision]').length, 0);
  assert.equal(h.$('wsSavedConstraints').querySelectorAll('script').length, 0);
});

test('external decisions retain a focused answer while immediately disabling stale submission', async t => {
  const owner = completed(), question = decision(owner); owner.status = 'blocked'; owner.decisions = [question];
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const answer = h.key(`decision-answer:${question.id}`); answer.value = 'Keep my draft'; await answer.emit('input'); answer.focus();
  owner.decisions[0].answer = 'A decision from another entry'; owner.updatedAt = 800; await h.controller.refresh();
  assert.equal(h.key(`decision-answer:${question.id}`), answer); assert.equal(answer.value, 'Keep my draft');
  assert.equal(h.key(`decision-submit:${question.id}`).disabled, true);
  assert.match(answer.closest('form')!.querySelector('.ws-form-status')!.textContent, /草稿仍保留/);
  h.$('wsTitle').focus(); await settle();
  assert.ok(h.key(`decision-revise:${question.id}`)); assert.match(h.$('wsRetainedDecisionDrafts').textContent, /Keep my draft/);
});

test('work-scoped approvals show exact previews and resolve only their immutable operation', async t => {
  const owner = work({ status: 'blocked' }), h = await harness(t, [owner]), approvalId = randomUUID();
  h.server.approvals = [{ id: approvalId, scopeKey: scopeA, sessionId: randomUUID(), state: 'pending', expiresAt: Date.now() + 60000, toolName: 'write_file', riskReason: 'Confirm exact file change', preview: { diff: '--- old\n+++ new\n+<script>literal</script>', worktreePath: 'E:/project/tree', cmdDigest: 'a'.repeat(64) } }];
  await h.controller.openWorkspace(owner.id, scopeA);
  assert.match(h.$('wsApprovals').textContent, /Confirm exact file change/); assert.match(h.$('wsApprovals').textContent, /\+<script>literal<\/script>/); assert.equal(h.$('wsApprovals').querySelectorAll('script').length, 0);
  const pending = deferred(), route = `/api/runtime/approvals/${approvalId}/resolve`;
  h.handlers.set(route, () => pending.promise);
  await h.key(`approval:${approvalId}:approved`).click(); await settle();
  assert.equal(h.key(`approval:${approvalId}:approved`).disabled, true);
  pending.resolve({}); await settle();
  const call = h.calls.find(call => call.url === route); assert.deepEqual(call.payload, { decision: 'approved' });
  assert.equal(h.$('wsApprovals').querySelectorAll('.ws-decision').length, 0);
});

test('scope revocation clears the selected work and keeps an honest actionable error', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  h.server.scopes = [h.server.scopes[1]];
  await assert.rejects(h.controller.refresh());
  assert.equal(h.$('wsDetail').hidden, true); assert.equal(h.$('wsOverview').hidden, false); assert.equal(h.$('wsErrorBox').hidden, false);
  assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 0);
});

test('late detail reads cannot replace another work and hidden views stop refreshing', async t => {
  const a = work(), b = work({ scopeKey: scopeB, title: 'Other work' }), h = await harness(t, [a, b]);
  const pending = deferred(); h.handlers.set(`/api/workspaces/${a.id}`, () => pending.promise);
  const openingA = h.controller.openWorkspace(a.id, scopeA); await settle();
  const openingB = h.controller.openWorkspace(b.id, scopeB); pending.resolve({ work: a }); await Promise.all([openingA, openingB]); await settle();
  assert.equal(h.$('wsTitle').textContent, 'Other work');
  assert.ok([...h.timers.values()].every(timer => timer.delay >= 20000));
  await h.visibility(true); assert.equal(h.timers.size, 0);
  const before = h.calls.length; await h.controller.refresh(); assert.equal(h.calls.length, before);
  await h.visibility(false); assert.ok(h.calls.length > before);
  h.controller.setVisible(false); const hiddenCalls = h.calls.length; await h.controller.refresh(); assert.equal(h.calls.length, hiddenCalls); assert.equal(h.timers.size, 0);
});

test('offline state keeps artifacts and drafts while disabling writes, then recovers without a frame reload', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const frame = h.$('wsArtifactContent').querySelector('iframe'); await h.$('wsReviseArtifact').click(); await h.fill('wsRevisionText', 'Offline draft');
  const route = `/api/workspaces?scopeKey=${encodeURIComponent(scopeA).replace(/%20/g, '+')}`;
  h.handlers.set(route, () => { throw new Error('Network unavailable'); });
  await assert.rejects(h.controller.refresh());
  assert.equal(h.$('wsErrorBox').hidden, false); assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); assert.equal(h.$('wsRevisionText').value, 'Offline draft'); assert.equal(h.$('wsRevisionSubmit').disabled, true);
  assert.ok([...h.timers.values()].every(timer => timer.delay >= 60000));
  h.handlers.delete(route); await h.controller.refresh();
  assert.equal(h.$('wsErrorBox').hidden, true); assert.equal(h.$('wsRevisionSubmit').disabled, false); assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame);
});

test('collaboration counts overlapping runs once per event, including the replaced planner and only the current revision', () => {
  const owner = work({ revision: 2, planning: { runId: randomUUID() }, tasks: [
    { id: 'guide', title: 'Guide', status: 'verified' }, { id: 'copy', title: 'Copy', status: 'verified' },
    { id: 'old', title: 'From previous revision', status: 'reused' },
    { id: 'delivery', title: 'Deliver', status: 'running', executionDependencies: ['guide', 'copy'] },
  ] });
  const run = (taskId: string, startedAt: number, finishedAt: number, harness = 'pi') => ({
    taskId, workId: owner.id, revision: 2, eventId: randomUUID(), status: 'finished', startedAt, finishedAt, route: { harness },
    metrics: { kind: 'adapter', adapterMs: 10, promptBytes: 44, usage: { inputTokens: 20, outputTokens: 5 } },
  });
  const first = run('guide', 200, 500);
  const runs = [
    first, { ...first }, { ...first, eventId: randomUUID(), revision: 1 }, { ...first, eventId: randomUUID(), workId: randomUUID() },
    { ...run('__plan', 100, 200), eventId: owner.planning.runId },
    { ...run('copy', 300, 400), metrics: { kind: 'adapter', adapterMs: 12, promptBytes: 34 } },
    { ...run('copy', 400, 500), metrics: { kind: 'runner' } },
    { ...run('delivery', 500, 0), status: 'running', metrics: undefined },
    { ...run('copy', 0, 200), outcome: 'blocked_before_start' }, { ...run('copy', 201, 450), status: 'superseded' },
    run('old', 50, 900), run('unknown', 50, 900), run('copy', 300, 200),
  ];
  const stats = workspaceModel.workspaceCollaboration({ work: owner, runs, observedAt: 700 });
  assert.equal(stats.peak, 2, 'adjacent attempts must not overlap');
  assert.equal(stats.active, 1); assert.equal(stats.start, 100); assert.equal(stats.span, 600);
  assert.equal(stats.runnerOnly, 1); assert.equal(stats.unmeasured, 0);
  assert.deepEqual(stats.engines, [{ engine: 'Pi', adapterMs: 32, turns: 3, inputTokens: 40, outputTokens: 10, reported: 2 }]);
  assert.deepEqual(stats.rows.map((row: any) => row.id), ['__plan', 'guide', 'copy', 'delivery', 'old']);
  assert.deepEqual(stats.rows[3].dependencies, ['Guide', 'Copy']);
  assert.equal(stats.rows[3].attempts[0].to, 700);
});

test('collaboration distinguishes legacy receipts, invalid usage, missing usage, and explicitly reported zero', () => {
  const owner = work();
  const run = () => ({ taskId: 'guide', eventId: randomUUID(), revision: 1, workId: owner.id, status: 'finished', startedAt: 20, finishedAt: 40, route: { harness: 'codex' } });
  const adapter = { kind: 'adapter', adapterMs: 0, promptBytes: 123 };
  const stats = workspaceModel.workspaceCollaboration({ work: owner, observedAt: 100,
    runs: [run(), { ...run(), metrics: { ...adapter, usage: { inputTokens: 0, outputTokens: 0 } } },
      { ...run(), metrics: { ...adapter, usage: { inputTokens: -1, outputTokens: 1 } } },
      { ...run(), metrics: { ...adapter, usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 } } },
      { ...run(), metrics: { ...adapter, adapterMs: -1 } }] });
  assert.equal(stats.unmeasured, 2); assert.equal(stats.engines[0].reported, 1);
  assert.equal(stats.engines[0].turns, 3); assert.equal(stats.engines[0].inputTokens, 0);
  assert.equal(stats.rows[0].attempts.filter((attempt: any) => attempt.metrics?.usage).length, 1);
});

test('collaboration tab exposes effective dependencies, blockers and live bars without replacing open disclosures on refresh', async t => {
  const owner = work({ status: 'running', tasks: [
    { id: 'writer', title: 'Writer', status: 'verified' },
    { id: 'peer', title: 'Review', status: 'running', reviewFor: 'writer', dependsOn: ['writer'] },
    { id: 'web', title: 'Web', status: 'pending', dependsOn: ['writer'], executionDependencies: ['peer'] },
    { id: 'docs', title: 'Docs', status: 'blocked', resumeCondition: 'Resolve the pending tool approval' },
    { id: 'deploy', title: 'Publish', status: 'stalled', lastFailure: '<img src=x onerror=alert(1)>', resumeCondition: 'Inspect first' },
  ] });
  const h = await harness(t, [owner]);
  const run = { workId: owner.id, revision: 1, taskId: 'writer', startedAt: 1000, finishedAt: 4000, status: 'finished', route: { harness: 'pi' } };
  const runs = [
    { ...run, eventId: randomUUID(), metrics: { kind: 'adapter', adapterMs: 220, promptBytes: 80, usage: { inputTokens: 125, outputTokens: 3 } } },
    { ...run, eventId: randomUUID(), startedAt: 4100, finishedAt: 4900, metrics: { kind: 'adapter', adapterMs: 90, promptBytes: 200 } },
    { ...run, eventId: randomUUID(), taskId: 'peer', startedAt: 5000, finishedAt: undefined, status: 'running' },
  ];
  let observedAt = 7000;
  h.handlers.set(`/api/workspaces/${owner.id}`, () => ({ work: structuredClone(owner), runs, observedAt, approvals: [] }));
  await h.controller.openWorkspace(owner.id, scopeA);
  const opener = h.$('wsStageStatus'); opener.focus(); await opener.click();
  assert.equal(h.document.activeElement, h.$('wsTabCollaboration'));
  assert.equal(h.$('wsContextCollaboration').hidden, false);
  assert.match(h.$('wsCollaborationStatus').textContent, /执行中 1.*峰值并行 1/);
  assert.match(h.$('wsEngineUsage').textContent, /Pi.*310 毫秒.*125 \/ 3.*仅 1\/2 次上报/);
  const timeline = h.$('wsTimeline');
  assert.match(timeline.textContent, /依赖：Review.*等待：Review/);
  assert.match(timeline.textContent, /等待工具审批/); assert.match(timeline.textContent, /Inspect first/);
  assert.match(timeline.textContent, /Token 未上报/);
  assert.equal(timeline.querySelectorAll('img').length, 0);
  assert.equal(timeline.querySelectorAll('rect').length, 3);
  const first = timeline.querySelector('details')!;
  first.open = true; first.querySelector('summary')!.focus();
  observedAt = 9000;
  await h.controller.refresh();
  assert.match(h.$('wsTimelineNote').textContent, /跨度 8.0 秒/);
  assert.equal(timeline.querySelector('details')!.open, true);
  assert.equal(h.document.activeElement, timeline.querySelector('summary'));
  await h.$('wsCloseContext').click(); assert.equal(h.document.activeElement, opener);
});

test('context drawer opens one panel, traps keyboard focus, and returns to an unchanged artifact and draft', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const frame = h.$('wsArtifactContent').querySelector('iframe'); await h.$('wsReviseArtifact').click(); await h.fill('wsRevisionText', 'A draft kept under the drawer');
  h.$('wsOpenContext').focus(); await h.$('wsOpenContext').click();
  assert.equal(h.$('wsContextDrawer').open, true); assert.equal(h.document.activeElement, h.$('wsTabPlan'));
  assert.equal(h.$('wsContextPlan').hidden, false); assert.equal(h.$('wsContextEvidence').hidden, true); assert.equal(h.$('wsContextActivity').hidden, true);
  await h.$('wsTabPlan').emit('keydown', { key: 'ArrowRight' });
  assert.equal(h.document.activeElement, h.$('wsTabEvidence')); assert.equal(h.$('wsTabEvidence').getAttribute('aria-selected'), 'true');
  assert.equal(h.$('wsContextPlan').hidden, true); assert.equal(h.$('wsContextEvidence').hidden, false);
  h.$('wsCloseContext').focus(); await h.$('wsCloseContext').emit('keydown', { key: 'Tab', shiftKey: true });
  assert.notEqual(h.document.activeElement, h.$('wsCloseContext')); assert.ok(h.$('wsContextDrawer').contains(h.document.activeElement));
  await h.document.activeElement.emit('keydown', { key: 'Tab' }); assert.equal(h.document.activeElement, h.$('wsCloseContext'));
  await h.controller.refresh(); assert.equal(h.$('wsContextDrawer').open, true); assert.equal(h.$('wsContextEvidence').hidden, false);
  await h.$('wsContextDrawer').emit('keydown', { key: 'Escape' });
  assert.equal(h.$('wsContextDrawer').open, false); assert.equal(h.document.activeElement, h.$('wsOpenContext'));
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); assert.equal(h.$('wsRevisionText').value, 'A draft kept under the drawer');
  await h.$('wsArtifactVerification').click(); assert.equal(h.$('wsContextEvidence').hidden, false);
  await h.$('wsContextDrawer').emit('cancel'); assert.equal(h.$('wsContextDrawer').open, false);
  h.$('wsMoreMenu').open = true; h.$('wsShowVersions').focus(); await h.$('wsShowVersions').click();
  assert.equal(h.$('wsMoreMenu').open, false); assert.equal(h.$('wsRevisionHistorySection').open, true);
  await h.$('wsCloseContext').click(); assert.equal(h.document.activeElement, h.$('wsMoreMenu').querySelector('summary'), 'a drawer opened from a closed menu returns to its visible trigger');
});

test('multiple product decisions and safety approvals occupy one current action and advance after explicit confirmation', async t => {
  const owner = completed(), first = decision(owner), second = decision(owner, { question: 'Which output format?', key: 'output', options: ['HTML', 'Markdown'] });
  owner.status = 'blocked'; owner.decisions = [first, second];
  const h = await harness(t, [owner]), approvalId = randomUUID();
  h.server.approvals = [{ id: approvalId, scopeKey: scopeA, state: 'pending', toolName: 'write_file', expiresAt: Date.now() + 60000, preview: { diff: '+exact change' } }];
  await h.controller.openWorkspace(owner.id, scopeA);
  const visiblePrimary = () => h.$('wsDetail').querySelectorAll('.ws-primary').filter(item => !item.closest('[hidden]'));
  assert.match(h.$('wsDecisionCount').textContent, /需要你决定.*1 \/ 3/);
  assert.equal(h.$('wsActionZone').querySelectorAll('[data-ws-decision]').length, 1); assert.equal(visiblePrimary().length, 1);
  assert.equal(visiblePrimary()[0]!.id, 'wsFocusAction'); assert.match(h.$('wsAttentionText').textContent, /3 项待确认/);
  assert.equal(h.$('wsActionZone').querySelector('.ws-decision-supplement')!.open, false);
  const frame = h.$('wsArtifactContent').querySelector('iframe'); await h.$('wsFocusAction').click();
  assert.equal(h.document.activeElement.tagName, 'h4'); assert.equal(visiblePrimary().length, 1); assert.equal(visiblePrimary()[0]!.dataset.wsKey, `decision-submit:${first.id}`);
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame);
  assert.equal(h.$('wsDefaultAction').hidden, true); assert.equal(h.$('wsRevisionPanel').hidden, true); assert.equal(h.$('wsRecovery').hidden, true);
  const before = h.calls.filter(call => call.payload).length;
  await h.key(`decision-choice:${first.id}:Keep it`).click(); assert.equal(h.calls.filter(call => call.payload).length, before, 'selecting never submits');
  await h.$('wsNextDecision').click(); assert.match(h.$('wsDecisionCount').textContent, /2 \/ 3/);
  await h.key(`decision-choice:${second.id}:HTML`).click(); await h.fill(`wsDecision-${second.id}`, 'Keep the navigation simple');
  await h.$('wsPreviousDecision').click(); assert.equal(h.key(`decision-choice:${first.id}:Keep it`).getAttribute('aria-pressed'), 'true');
  h.handlers.set(`/api/workspaces/${owner.id}/decisions/${first.id}/resolve`, (payload: any) => { first.answer = payload.answer; owner.updatedAt += 10; return { work: structuredClone(owner) }; });
  await h.key(`decision-submit:${first.id}`).closest('form')!.emit('submit'); await settle();
  assert.match(h.$('wsDecisionCount').textContent, /1 \/ 2/); assert.equal(h.key(`decision-answer:${second.id}`).value, 'Keep the navigation simple'); assert.equal(visiblePrimary().length, 1);
  await h.$('wsNextDecision').click(); assert.match(h.$('wsDecisionCount').textContent, /核对操作.*2 \/ 2/);
  assert.equal(h.$('wsActionZone').querySelectorAll('[data-ws-decision]').length, 0); assert.match(h.$('wsApprovals').textContent, /exact change/); assert.equal(visiblePrimary()[0]!.textContent, '批准这次操作');
  await h.$('wsPreviousDecision').click();
  h.handlers.set(`/api/workspaces/${owner.id}/decisions/${second.id}/resolve`, (payload: any) => { second.answer = payload.answer; owner.updatedAt += 10; return { work: structuredClone(owner) }; });
  await h.key(`decision-submit:${second.id}`).closest('form')!.emit('submit'); await settle();
  const saved = h.calls.find(call => call.url.includes(second.id) && call.payload); assert.equal(saved.payload.answer, 'HTML\nKeep the navigation simple');
  assert.match(h.$('wsDecisionCount').textContent, /核对操作.*1 \/ 1/);
  h.handlers.set(`/api/runtime/approvals/${approvalId}/resolve`, () => ({})); await h.key(`approval:${approvalId}:approved`).click(); await settle();
  assert.equal(h.$('wsDecisionNavigation').hidden, true); assert.equal(h.$('wsDefaultAction').hidden, false); assert.equal(visiblePrimary().length, 1); assert.equal(visiblePrimary()[0]!.id, 'wsReviseArtifact');
});

test('check editors follow requirement text when lines move and never parse an executable as a shell command', async t => {
  const h = await harness(t, []); await h.$('wsNew').click(); await h.fill('wsGoal', 'Export'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Totals\nOutput');
  const host = h.$('wsStartChecks'), mode = host.querySelector('select')!;
  mode.value = 'command'; await mode.emit('change');
  const [exe, args] = host.querySelectorAll('input');
  exe!.value = 'verify'; await exe!.emit('input'); args!.value = '["two words"]'; await args!.emit('input');
  await h.fill('wsAcceptance', 'Output\nTotals'); await h.controller.refresh();
  assert.equal(host.querySelectorAll('select')[1]!.value, 'command');
  await h.$('wsStartForm').emit('submit');
  const conditions = h.calls.find(call => call.payload?.acceptanceConditions).payload.acceptanceConditions;
  assert.equal(conditions[0].command, undefined); assert.deepEqual(conditions[1].command, { executable: 'verify', args: ['two words'] });
});

test('direct delivery requires an explicit selection and exactly one bound file without planning or review', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Export'); await h.$('wsStartForm').emit('submit');
  const direct = h.$('wsDirectDelivery');
  assert.equal(direct.checked, false); assert.equal(direct.closest('label')!.hidden, true);
  Object.assign(h.runtime.scopeEngines[0], { planningAvailable: true, directDeliveryAvailable: true, reviewHarnesses: ['claude'] });
  await h.controller.refresh();
  assert.equal(direct.disabled, false);
  direct.checked = true; await direct.emit('change');
  assert.equal(h.$('wsAutoPlan').disabled, true); assert.equal(h.$('wsStartReviewer').disabled, true);
  await h.fill('wsAcceptance', 'Export the page');
  await h.$('wsStartForm').emit('submit'); assert.match(h.$('wsStartStatus').textContent, /一个指定的非空文件/);
  const host = h.$('wsStartChecks'), mode = host.querySelector('select')!;
  mode.value = 'artifact'; await mode.emit('change');
  const target = host.querySelector('input')!;
  target.value = 'report.html'; await target.emit('input');
  h.runtime.scopeEngines[0].directDeliveryAvailable = false; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit'); assert.match(h.$('wsStartStatus').textContent, /需要支持该模式/);
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.runtime.scopeEngines[0].directDeliveryAvailable = true; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit');
  const payload = h.calls.find(call => call.payload).payload;
  assert.equal(payload.directDelivery, true);
  assert.deepEqual(payload.tasks[0].writePaths, ['report.html']);
  assert.equal(payload.acceptanceConditions[0].artifactPath, 'report.html');
  assert.equal(payload.tasks[0].reviewHarness, undefined);
  assert.equal(workCreateSchema.safeParse(payload).success, true);
});

test('economy preview counts the requested review and final check, separates project drafts and keeps an exact run limit', async t => {
  const h = await harness(t, []);
  Object.assign(h.runtime.scopeEngines[0], { planningAvailable: true, reviewHarnesses: ['claude'] });
  await h.controller.refresh(); await h.$('wsNew').click(); await h.fill('wsGoal', 'Build a chart');
  await h.$('wsStartForm').emit('submit');
  assert.equal(h.$('wsEconomy').checked, false); assert.match(h.$('wsBudgetPreview').textContent, /至少 2 次.*上限 12/);
  for (const id of ['wsEconomy', 'wsAutoPlan']) { h.$(id).checked = true; await h.$(id).emit('change'); }
  h.$('wsStartReviewer').value = 'claude'; await h.$('wsStartReviewer').emit('change');
  await h.fill('wsMaxRuns', '3'); await h.$('wsStartForm').emit('submit');
  assert.equal(h.$('wsBudgetOptions').open, true);
  assert.match(h.$('wsBudgetPreview').textContent, /精简协作.*至少 4 次.*上限 3/);
  assert.match(h.$('wsBudgetSteps').textContent, /只读规划.*实施.*指定复核.*最终验收/);
  assert.match(h.$('wsBudgetWarning').textContent, /至少需要 4 次/);
  assert.equal(h.calls.some(call => call.payload), false);
  for (const value of ['1.5', '0', '101', '1e1']) {
    await h.fill('wsMaxRuns', value); await h.$('wsStartForm').emit('submit');
    assert.equal(h.calls.some(call => call.payload), false);
  }
  await h.fill('wsMaxRuns', '6');
  h.$('wsStartScope').value = scopeB; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(h.$('wsEconomy').checked, false); assert.equal(h.$('wsMaxRuns').value, '');
  h.$('wsStartScope').value = scopeA; await h.$('wsStartScope').emit('change'); await settle();
  assert.equal(h.$('wsEconomy').checked, true); assert.equal(h.$('wsMaxRuns').value, '6');
  await h.$('wsStartForm').emit('submit');
  const payload = workCreateSchema.parse(h.calls.find(call => call.payload).payload);
  assert.equal(payload.preferences.economy, true); assert.equal(payload.preferences.maxRuns, 6);
  assert.equal(payload.planning?.reviewHarness, 'claude'); assert.equal(payload.directDelivery, undefined);
  assert.equal(workspaceModel.workspaceStartBudget({ directDelivery: true, maxRuns: 1 }).steps.length, 1);
});

test('economy collaboration shows the cumulative shortfall and retries one guarded increase without revising work', async t => {
  const owner = work({ status: 'budget_exhausted', planning: { mergedSteps: 1 },
    preferences: { economy: true, maxConcurrentTasks: 2, maxRuns: 4, maxWallTimeMs: 100000, allowedHarnesses: ['pi'] },
    usage: { runs: 3, wallTimeMs: 7000 }, runBudget: { remaining: 1, required: 2, spare: -1, concurrency: 1 } });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  await h.$('wsStageStatus').click();
  assert.match(h.$('wsState').textContent, /额度不足/);
  assert.match(h.$('wsRunBudget').textContent, /累计已用 3 \/ 4 次.*剩余 1 次.*还需 2 次.*合并 1 个/);
  assert.match(h.$('wsTimeline').textContent, /剩余额度不足以完成交付/);
  assert.doesNotMatch(h.$('wsTimeline').textContent, /执行额度已用完/);
  assert.equal(h.$('wsIncreaseBudget').hidden, false);
  h.$('wsIncreaseBudget').open = true;
  await h.fill('wsIncreaseLimit', '4'); await h.$('wsIncreaseForm').emit('submit');
  assert.match(h.$('wsIncreaseStatus').textContent, /5 至 100/); assert.equal(h.calls.some(call => call.payload), false);
  const url = `/api/workspaces/${owner.id}/budget`;
  let attempts = 0;
  h.handlers.set(url, () => {
    if (++attempts === 1) throw new Error('response lost');
    owner.preferences.maxRuns = 7; owner.status = 'running'; owner.updatedAt++;
    owner.runBudget = { remaining: 4, required: 2, spare: 2, concurrency: 2 };
    return { work: structuredClone(owner), inserted: false };
  });
  await h.fill('wsIncreaseLimit', '7'); await h.$('wsIncreaseForm').emit('submit');
  await h.controller.refresh(); assert.equal(h.$('wsIncreaseLimit').value, '7');
  await h.$('wsIncreaseForm').emit('submit');
  const posts = h.calls.filter(call => call.payload);
  assert.equal(posts.length, 2); assert.deepEqual(posts[0], posts[1]); assert.equal(posts[0].url, url);
  assert.deepEqual(posts[0].payload, { requestKey: posts[0].payload.requestKey, expectedRevision: 1, expectedMaxRuns: 4, expectedRuns: 3, maxRuns: 7 });
  assert.ok(posts[0].payload.requestKey); assert.equal(h.$('wsIncreaseBudget').hidden, true);
  assert.match(h.$('wsRunBudget').textContent, /累计已用 3 \/ 7 次/);
});

test('correction rechecks require explicit selection, preserve the reviewer and explain conditional run cost', async t => {
  const h = await harness(t, []);
  h.runtime.scopeEngines[0].reviewHarnesses = ['claude'];
  await h.controller.refresh(); await h.$('wsNew').click(); await h.fill('wsGoal', 'Review the export');
  await h.$('wsStartForm').emit('submit'); await h.fill('wsAcceptance', 'Check totals');
  const reviewer = h.$('wsStartReviewer'), recheck = h.$('wsRecheckFixes');
  assert.equal(recheck.closest('label')?.hidden, true); assert.equal(recheck.checked, false);
  reviewer.value = 'claude'; await reviewer.emit('change');
  assert.equal(recheck.closest('label')?.hidden, false); assert.equal(recheck.checked, false);
  recheck.checked = true; await recheck.emit('change'); await h.controller.refresh();
  assert.equal(recheck.checked, true); assert.match(h.$('wsBudgetSteps').textContent, /阻断问题.*复验/);
  assert.match(h.$('wsBudgetPreview').textContent, /至少 3 次/);
  reviewer.value = ''; await reviewer.emit('change'); assert.equal(recheck.checked, false);
  reviewer.value = 'claude'; await reviewer.emit('change'); recheck.checked = true; await recheck.emit('change');
  await h.$('wsStartForm').emit('submit');
  const submitted = workCreateSchema.parse(h.calls.find(item => item.payload).payload);
  assert.equal(submitted.preferences.recheckFixes, true); assert.equal(submitted.tasks?.[0]?.reviewHarness, 'claude');
  assert.throws(() => workspaceCreateInput({ goal: 'Fix', scopeKey: scopeA, recheckFixes: true, acceptanceCriteria: 'Correct' }), /指定独立复核/);
  const automatic = workspaceCreateInput({ goal: 'Fix', scopeKey: scopeA, autoPlan: true, reviewHarness: 'pi', recheckFixes: true });
  assert.equal(automatic.planning?.reviewHarness, 'pi'); assert.equal(automatic.preferences.recheckFixes, true);
});

test('review quality shows only current per-finding file proof, not a self-rating or final acceptance', async t => {
  const runId = randomUUID(), proof = `${runId}_finding_1`, treeOid = 'a'.repeat(40), manifestDigest = 'b'.repeat(64);
  const owner = work({ status: 'running' }); owner.preferences.recheckFixes = true;
  const first = owner.tasks[0];
  first.status = 'verified';
  owner.tasks.push({ ...first, id: 'peer_original', title: 'Review', kind: 'review', reviewFor: first.id, harness: 'pi' },
    { ...first, id: 'integrate_fix', kind: 'integration', integrationFor: first.id },
    { ...first, id: 'peer_check', kind: 'review', reviewFor: 'integrate_fix', recheckOf: 'peer_original', harness: 'pi', handoff: { review: { verdict: 'pass' } } });
  owner.outputs = { integrate_fix: { treeOid }, peer_check: { treeOid, manifestDigest } };
  owner.evidence = [{ id: proof, runId, revision: 1, taskId: 'peer_check', kind: 'file', passed: true, conditionIds: [],
    path: 'guide.html', treeOid, manifestDigest, summary: 'Checked header in the file' }];
  owner.reviewQuality = { reviews: 1, reviewed: 1, score: 100, confirmed: 1, required: true,
    findings: [{ id: 'finding_1', moduleId: first.id, reviewId: 'peer_original', checkId: 'peer_check', fixId: 'integrate_fix',
      status: 'confirmed', text: 'Restore <strong>header</strong>', evidenceId: proof, path: 'guide.html' }] };
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  await h.$('wsArtifactVerification').click(); h.$('wsReviewQuality').open = true;
  assert.match(h.$('wsReviewScore').textContent, /1 \/ 1.*100%/);
  assert.match(h.$('wsReviewFindings').textContent, /Write and verify the guide.*复验通过.*<strong>header.*Pi.*guide\.html\nChecked header/);
  assert.equal(h.$('wsReviewFindings').querySelectorAll('strong').length, 1);
  assert.equal(workState(owner).complete, false);
  owner.evidence[0].manifestDigest = 'c'.repeat(64); owner.updatedAt++;
  await h.controller.refresh();
  assert.equal(h.$('wsReviewQuality').open, true); assert.match(h.$('wsReviewScore').textContent, /0 \/ 1.*0%/);
  assert.doesNotMatch(h.$('wsReviewFindings').textContent, /Checked header/);
  owner.reviewQuality.findings = []; owner.updatedAt++; await h.controller.refresh();
  assert.match(h.$('wsReviewScore').textContent, /无阻断问题/); assert.doesNotMatch(h.$('wsReviewScore').textContent, /100%/);
  delete owner.reviewQuality; owner.updatedAt++; await h.controller.refresh();
  assert.equal(h.$('wsReviewQuality').hidden, true);
});

test('automatic planning is opt-in, allows just a goal, retains the selected reviewer and never downgrades to a writer', async t => {
  const h = await harness(t, []);
  await h.$('wsNew').click(); await h.fill('wsGoal', 'Build a dashboard'); await h.$('wsStartForm').emit('submit');
  const planning = h.$('wsAutoPlan');
  assert.equal(planning.checked, false); assert.equal(planning.disabled, true); assert.equal(h.$('wsAcceptance').required, true);
  h.runtime.scopeEngines[0].planningAvailable = true; h.runtime.scopeEngines[0].reviewHarnesses = ['claude'];
  await h.controller.refresh();
  assert.equal(planning.disabled, false);
  planning.checked = true; await planning.emit('change');
  assert.equal(h.$('wsAcceptance').required, false);
  h.$('wsStartReviewer').value = 'claude'; await h.$('wsStartReviewer').emit('change');
  h.runtime.scopeEngines[0].planningAvailable = false; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit'); assert.equal(planning.checked, true);
  assert.match(h.$('wsStartStatus').textContent, /自动分工暂不可用/);
  assert.equal(h.calls.some(item => item.payload), false);
  h.runtime.scopeEngines[0].planningAvailable = true; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit');
  const payload = h.calls.find(item => item.payload).payload;
  assert.equal(payload.tasks, undefined); assert.equal(payload.acceptanceConditions, undefined);
  assert.deepEqual(payload.planning, { reviewHarness: 'claude' }); assert.equal(payload.goal, 'Build a dashboard');
  assert.equal(workCreateSchema.safeParse(payload).success, true);
  const revision = workspaceRevisionInput({ text: 'Add a chart', acceptanceCriteria: 'Show trends' }, work({ planning: payload.planning, tasks: [{ id: '__plan', kind: 'planning' }] }));
  assert.equal(revision.tasks, undefined);
  assert.equal(revision.acceptanceConditions!.at(-1)?.text, 'Show trends');
});

test('the workspace plan displays automatic dependencies and scoped writes as plain text', async t => {
  const owner = work({ planning: { summary: 'Plan <script>not markup</script>' },
    tasks: [{ id: 'api', title: 'Data', status: 'queued', writePaths: ['src/api'] },
      { id: 'csv', title: 'CSV', status: 'pending', writePaths: ['src/api/csv.ts'], serializedAfter: ['api'], executionDependencies: ['api'] }] });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const plan = h.$('wsSavedPlan');
  assert.match(plan.textContent, /Plan <script>not markup/); assert.equal(plan.querySelectorAll('script').length, 0);
  assert.match(plan.textContent, /修改范围：src\/api\/csv.ts/); assert.match(plan.textContent, /写入范围重叠/);
  assert.match(plan.textContent, /等待前置部分：Data/);
});

test('reviewer choices are scoped, never silently downgraded, and remain in the plan on revision', async t => {
  const h = await harness(t, []);
  h.runtime.scopeEngines[0].reviewHarnesses = ['claude', 'unknown'];
  await h.controller.refresh(); await h.$('wsNew').click(); await h.fill('wsGoal', 'Export'); await h.$('wsStartForm').emit('submit');
  await h.fill('wsAcceptance', 'Usable report');
  const reviewer = h.$('wsStartReviewer');
  assert.deepEqual(reviewer.children.map(item => item.value), ['', 'claude']);
  reviewer.value = 'claude'; await reviewer.emit('change');
  h.runtime.scopeEngines[0].reviewHarnesses = []; await h.controller.refresh();
  await h.$('wsStartForm').emit('submit'); assert.match(h.$('wsStartStatus').textContent, /复核引擎暂不可用/);
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  h.runtime.scopeEngines[0].reviewHarnesses = ['claude']; await h.controller.refresh(); await h.$('wsStartForm').emit('submit');
  const payload = h.calls.find(call => call.payload?.tasks).payload;
  assert.equal(payload.tasks[0].reviewHarness, 'claude');
  const revision = workspaceRevisionInput({ text: 'Check totals', acceptanceCriteria: 'Include totals' }, work({ tasks: payload.tasks }));
  assert.equal(revision.tasks?.[0].reviewHarness, 'claude');
});

test('operator acceptance displays the exact candidate and requires an explicit choice', async t => {
  const owner = work({ status: 'blocked' }), check = commandEvidence(owner), file = artifact(owner);
  const candidate = decision(owner, { options: ['确认通过', '退回修改'], acceptance: { runId: check.runId, conditionIds: ['checks'], artifacts: [file], treeOid: 'a', manifestDigest: 'b' } });
  owner.decisions = [candidate]; owner.evidence = [{ ...check, treeOid: 'a', manifestDigest: 'b' }];
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const card = h.$('wsGeneralDecisions');
  assert.match(card.textContent, /Installation commands pass/); assert.match(card.textContent, /--version/);
  assert.equal(card.querySelector('a')!.href, artifactContentUrl(owner.id, file.id));
  assert.equal(card.querySelector('textarea'), undefined);
  await card.querySelector('form')!.emit('submit'); assert.equal(h.calls.some(call => call.payload?.answer), false);
  await h.key(`decision-choice:${candidate.id}:确认通过`).click(); await card.querySelector('form')!.emit('submit');
  assert.equal(h.calls.find(call => call.payload?.answer).payload.answer, '确认通过');
});

test('create requires a reviewed second step, retains the draft on back, and explains disabled execution', async t => {
  const h = await harness(t, []); await h.$('wsNew').click(); await h.fill('wsGoal', 'My full original plan');
  assert.equal(h.$('wsStartGoalStep').hidden, false); assert.equal(h.$('wsStartConfirmStep').hidden, true);
  await h.$('wsStartForm').emit('submit');
  assert.equal(h.$('wsStartGoalStep').hidden, true); assert.equal(h.$('wsPlan').value, 'My full original plan'); assert.equal(h.$('wsAcceptance').value, '');
  assert.equal(h.calls.filter(call => call.payload).length, 0);
  await h.$('wsStartForm').emit('submit'); assert.match(h.$('wsStartStatus').textContent, /至少填写一项/);
  await h.fill('wsPlan', 'An explicit edited plan'); await h.fill('wsAcceptance', 'A condition I chose');
  await h.$('wsStartPrevious').click(); assert.equal(h.$('wsGoal').value, 'My full original plan'); await h.$('wsStartForm').emit('submit');
  assert.equal(h.$('wsPlan').value, 'An explicit edited plan'); assert.equal(h.$('wsAcceptance').value, 'A condition I chose');
  assert.equal(h.$('wsAllowFileWrites').checked, false); assert.equal(h.$('wsAllowDeclaredChecks').checked, false);
  h.$('wsAllowFileWrites').checked = true; await h.$('wsAllowFileWrites').emit('change');
  h.$('wsAllowDeclaredChecks').checked = true; await h.$('wsAllowDeclaredChecks').emit('change');
  assert.equal(h.$('wsAutomationSummary').hidden, false); assert.match(h.$('wsAutomationSummary').textContent, /隔离工作目录.*已配置的验证命令/);
  await h.$('wsStartPrevious').click(); await h.$('wsStartForm').emit('submit'); assert.equal(h.$('wsAllowFileWrites').checked, true);
  const settings = workCreateSchema.parse({ ...workspaceCreateInput({ scopeKey: scopeA, goal: 'goal', acceptanceCriteria: 'check', allowFileWrites: true, allowDeclaredChecks: true }), requestKey: randomUUID() });
  assert.deepEqual(settings.preferences.automation, { allowFileWrites: true, allowDeclaredChecks: true });
  h.server.enabled = false; await h.controller.refresh(); await h.$('wsStartForm').emit('submit');
  assert.match(h.$('wsStartStatus').textContent, /执行尚未启用.*草稿已保留/); assert.equal(h.calls.filter(call => call.payload).length, 0);
});

test('work filters show real counts and returning from a project work restores the full list', async t => {
  const ready = completed(), active = work({ scopeKey: scopeB }), waiting = work({ status: 'blocked' }); waiting.decisions = [decision(waiting), decision(waiting)];
  const h = await harness(t, [ready, active, waiting]);
  assert.match(h.$('wsOverviewTitle').textContent, /2 项决定.*1 项工作/); assert.equal(h.key('filter:all').textContent, '全部 3'); assert.equal(h.key('filter:attention').textContent, '需要我 1');
  await h.key('filter:attention').click(); assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 1);
  await h.key('filter:all').click(); await h.key(`open:${active.id}`).click(); await settle(); await h.$('wsBack').click(); await settle();
  assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 3); assert.equal(h.$('wsScope').value, '');
  waiting.status = 'running'; waiting.tasks[0].status = 'running'; waiting.updatedAt += 10; await h.controller.refresh();
  assert.equal(h.key('filter:attention').textContent, '需要我 1'); assert.equal(h.key('filter:active').textContent, '进行中 2', 'a real running work remains in progress even while a product decision is pending');
});

test('a revision retry after an ambiguous response retains the original full body after a newer read', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsReviseArtifact').click();
  const frame = h.$('wsArtifactContent').querySelector('iframe'); await h.fill('wsRevisionText', 'An uncertain change'); await h.fill('wsRevisionAcceptance', 'A new check');
  const route = `/api/workspaces/${owner.id}/revisions`; let attempts = 0;
  h.handlers.set(route, () => { if (++attempts === 1) { owner.revision = 2; owner.updatedAt = 900; throw new Error('Response lost'); } return { work: structuredClone(owner), inserted: false }; });
  await h.$('wsRevisionForm').emit('submit'); await h.controller.refresh();
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); await h.$('wsRevisionForm').emit('submit'); await settle();
  const posts = h.calls.filter(call => call.url === route && call.payload); assert.equal(posts.length, 2); assert.deepEqual(posts[0].payload, posts[1].payload); assert.equal(posts[1].payload.expectedRevision, 1);
});

test('recovery sends new evidence only to the selected stalled module and never retargets a draft after refresh', async t => {
  const owner = work({ status: 'stalled' });
  owner.tasks[0].status = 'stalled'; owner.tasks[0].attempts = 1;
  owner.tasks.push({ ...owner.tasks[0], id: 'other', title: 'Second writer' });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  const list = h.$('wsRecoveryModules');
  assert.equal(h.$('wsRecoveryScope').hidden, false);
  assert.equal(h.$('wsRecoverySubmit').disabled, true);
  assert.throws(() => workspaceResumeInput({ evidence: 'new info' }, owner), /请选择/);
  assert.throws(() => workspaceResumeInput({ evidence: 'new info', taskIds: ['other', 'missing'] }, owner), /已变化/);
  await h.fill('wsRecoveryEvidence', 'Second writer can now use the revised format');
  const box = list.querySelectorAll('input')[0]!;
  box.checked = true; await box.emit('change'); assert.equal(h.$('wsRecoverySubmit').disabled, false);
  owner.tasks[0].status = 'verified'; owner.updatedAt = 501; await h.controller.refresh();
  assert.equal(h.$('wsRecoverySubmit').disabled, true); assert.match(h.$('wsRecoveryStatus').textContent, /重新选择/);
  assert.match(h.$('wsRecoveryEvidence').value, /Second writer/);
  const remaining = list.querySelector('input')!;
  assert.equal(remaining.checked, false); remaining.checked = true; await remaining.emit('change');
  const route = `/api/workspaces/${owner.id}/resume`;
  h.handlers.set(route, () => ({ work: structuredClone(owner), inserted: true }));
  await h.$('wsRecoveryForm').emit('submit'); await settle();
  const payload = h.calls.find(call => call.url === route).payload;
  assert.deepEqual(payload.taskIds, ['other']); assert.equal(payload.expectedRevision, 1);
  assert.equal(workResumeSchema.safeParse(payload).success, true);
});

test('an uncertain attempt needs inspection, and refreshed attempts invalidate confirmation but preserve evidence', async t => {
  const owner = work({ status: 'stalled' });
  const diagnosis = { code: 'quota', title: '引擎额度不足或限流', guidance: '确认额度恢复后再继续。', requiresInspection: true };
  Object.assign(owner.tasks[0], { status: 'stalled', attempts: 1, diagnosis, lastFailure: diagnosis.title, resumeCondition: diagnosis.guidance });
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  assert.equal(h.$('wsRecoveryInspection').hidden, false);
  assert.equal(h.$('wsRecoverySubmit').disabled, true);
  assert.match(h.$('wsRecoveryReason').textContent, /引擎额度不足或限流.*确认额度恢复/);
  assert.equal(h.$('wsRecoveryReason').textContent.split(diagnosis.title).length, 2);
  await h.fill('wsRecoveryEvidence', 'The original files are present and the quota has reset.');
  await h.$('wsRecoveryForm').emit('submit'); assert.equal(h.calls.some(item => item.payload), false);
  const check = h.$('wsRecoveryInspected');
  check.checked = true; await check.emit('change'); assert.equal(h.$('wsRecoverySubmit').disabled, false);
  owner.tasks[0].attempts = 2; owner.updatedAt++;
  await h.controller.refresh();
  assert.equal(check.checked, false); assert.equal(h.$('wsRecoverySubmit').disabled, true);
  assert.match(h.$('wsRecoveryEvidence').value, /quota has reset/);
  const selected = h.$('wsRecoveryModules').querySelector('input')!;
  selected.checked = true; await selected.emit('change');
  assert.match(h.$('wsRecoveryTarget').textContent, /第 2 次执行/);
  assert.equal(h.$('wsRecoverySubmit').disabled, true);
  check.checked = true; await check.emit('change');
  const route = `/api/workspaces/${owner.id}/resume`;
  h.handlers.set(route, () => ({ work: structuredClone(owner), inserted: true }));
  await h.$('wsRecoveryForm').emit('submit');
  const payload = h.calls.find(item => item.url === route).payload;
  assert.deepEqual(payload.expectedAttempts, { guide: 2 }); assert.equal(payload.inspected, true);
  assert.equal(workResumeSchema.safeParse(payload).success, true);
});

test('recovery takes the primary action and exhausted budgets retain the scene without a continue action', async t => {
  const owner = completed(); owner.status = 'stalled'; owner.tasks[0].status = 'stalled'; owner.tasks[0].lastFailure = 'Tool is missing'; owner.tasks[0].resumeCondition = 'Install the required executable';
  const h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA);
  assert.equal(h.$('wsRecovery').hidden, false); assert.equal(h.$('wsDefaultAction').hidden, true); assert.match(h.$('wsRecoveryReason').textContent, /Install the required executable/);
  owner.status = 'budget_exhausted'; owner.updatedAt = 999; await h.controller.refresh();
  assert.equal(h.$('wsRecovery').hidden, true); assert.equal(h.$('wsReviseArtifact').hidden, true); assert.equal(h.$('wsReviseGoal').hidden, true); assert.match(h.$('wsNextStep').textContent, /额度已用完.*现场均已保存/);
});

test('current verification sources must match the saved command or artifact path', () => {
  const owner = completed(); owner.acceptanceConditions[0].command = { executable: 'node', args: ['required-check.mjs'] }; owner.acceptanceConditions[1].artifactPath = 'other-guide.html';
  assert.deepEqual(workConditions(owner).map(item => item.state), ['pending', 'pending']);
  owner.evidence[0].command = { executable: 'node', args: ['required-check.mjs'], exitCode: 0, output: 'verified' }; owner.evidence[1].path = 'other-guide.html';
  assert.deepEqual(workConditions(owner).map(item => item.state), ['passed', 'passed']);
});

test('a new pending decision preserves the focused revision draft until the operator enters that decision', async t => {
  const owner = completed(), h = await harness(t, [owner]); await h.controller.openWorkspace(owner.id, scopeA); await h.$('wsReviseArtifact').click();
  await h.fill('wsRevisionText', 'Keep this unfinished thought'); const field = h.$('wsRevisionText'); field.focus(); const frame = h.$('wsArtifactContent').querySelector('iframe');
  owner.decisions = [decision(owner)]; owner.status = 'blocked'; owner.updatedAt = 900; await h.controller.refresh();
  assert.equal(h.document.activeElement, field); assert.equal(field.value, 'Keep this unfinished thought'); assert.equal(h.$('wsRevisionPanel').hidden, false);
  assert.equal(h.$('wsRevisionSubmit').disabled, true); assert.equal(h.$('wsFocusAction').classList.contains('ws-primary'), true);
  assert.equal(h.$('wsActionZone').querySelectorAll('[data-ws-decision]').length, 0, 'a pending question is not stacked beside a focused revision editor');
  await h.$('wsFocusAction').click(); assert.equal(h.$('wsRevisionPanel').hidden, true); assert.equal(h.document.activeElement.textContent, owner.decisions[0].question);
  assert.equal(field.value, 'Keep this unfinished thought'); assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame);
});

test('selected work links restore safely on reload and the overview action focuses the current decision', async t => {
  const owner = completed(), question = decision(owner); owner.decisions = [question]; owner.status = 'blocked';
  const h = await harness(t, [owner], false, `?layout=compact&work=${owner.id}`);
  assert.equal(h.$('wsDetail').hidden, false); assert.equal(h.$('wsTitle').textContent, owner.title);
  const reload = await harness(t, [owner], false, h.location.search); assert.equal(reload.$('wsTitle').textContent, owner.title); assert.equal(reload.$('wsDetail').hidden, false);
  await h.$('wsBack').click(); await settle(); assert.equal(h.location.search, '?layout=compact');
  await h.key(`open:${owner.id}`).click(); await settle();
  assert.equal(h.document.activeElement.tagName, 'h4'); assert.equal(h.document.activeElement.textContent, question.question);
  assert.equal(new URLSearchParams(h.location.search).get('work'), owner.id); assert.equal(new URLSearchParams(h.location.search).get('layout'), 'compact');
  for (const search of ['?work=../secrets', '?work=https://evil.example', `?work=${owner.id}&work=${randomUUID()}`]) {
    const invalid = await harness(t, [owner], false, search); assert.equal(invalid.$('wsOverview').hidden, false); assert.equal(invalid.calls.filter(call => call.url === `/api/workspaces/${owner.id}`).length, 0);
  }
});

test('initial decision order uses demonstrable downstream dependencies and keeps ties stable', () => {
  const owner = work(), broad = decision(owner, { key: 'root', taskIds: ['root'] }), narrow = decision(owner, { key: 'leaf', taskIds: ['leaf'] }), tied = decision(owner, { key: 'leaf_again', taskIds: ['leaf'] });
  owner.tasks = [{ id: 'root', title: 'Root', dependsOn: [] }, { id: 'branch', title: 'Branch', dependsOn: ['root'] }, { id: 'leaf', title: 'Leaf', dependsOn: ['branch'] }];
  owner.decisions = [narrow, tied, broad];
  assert.deepEqual(workspaceModel.pendingWorkDecisions(owner).map(item => item.id), [broad.id, narrow.id, tied.id]);
  owner.tasks = []; assert.deepEqual(workspaceModel.pendingWorkDecisions(owner).map(item => item.id), [narrow.id, tied.id, broad.id]);
});

test('all main views use direct same-shell tabs with keyboard navigation, titles and visibility gating', async t => {
  const h = await harness(t, [completed()], true), nav = h.document.querySelector('.console-nav');
  const tabs = nav.querySelectorAll('[data-console-view]');
  const views = ['overview', 'workspaces', 'devices', 'jobs', 'access', 'activity', 'settings'];
  const titles: Record<string, string> = { overview: '设备总览', workspaces: '工作空间', devices: '设备与项目', jobs: '执行与输出', access: '客户端访问', activity: '操作记录', settings: '连接与安全' };
  assert.deepEqual(tabs.map((tab: any) => tab.dataset.consoleView), views);
  for (const tab of tabs) assert.equal(tab.closest('[role="tablist"]'), tabs[0].closest('[role="tablist"]'));
  const shell = ['.console-topbar', '.console-kpis', '.console-nav', '.console-view-heading', '.console-footer'].map(selector => ({ selector, element: h.document.querySelector(selector) }));
  const panels = h.document.querySelectorAll('[data-console-panel]');
  const selected = (view: string) => {
    assert.equal(h.shellController.view, view); assert.equal(h.document.body.dataset.consoleView, view); assert.equal(h.location.hash, `#${view}`);
    assert.equal(h.document.title, `${titles[view]} · HomeAgent`); assert.equal(h.$('viewTitle').textContent, titles[view]);
    assert.equal(h.managementVisibility.at(-1), ['devices', 'jobs', 'settings'].includes(view), `${view} gates project administration and history`);
    for (const panel of panels) {
      assert.equal(h.$(panel.id), panel, 'navigation retains the existing panel DOM');
      assert.equal(panel.hidden, panel.dataset.consolePanel !== view);
      assert.equal(panel.getAttribute('role'), 'tabpanel'); assert.equal(panel.getAttribute('aria-labelledby'), `console-tab-${panel.dataset.consolePanel}`);
    }
    for (const tab of tabs) {
      const active = tab.dataset.consoleView === view;
      assert.equal(tab.getAttribute('role'), 'tab'); assert.equal(tab.getAttribute('aria-selected'), String(active));
      assert.equal(tab.classList.contains('is-selected'), active); assert.equal(tab.tabIndex, active ? 0 : -1);
    }
    for (const panel of h.document.querySelectorAll('[data-view]')) assert.equal(panel.hidden, panel.dataset.view !== view, `${panel.dataset.view} operational content follows its parent panel`);
    for (const { selector, element } of shell) {
      assert.ok(element); assert.equal(h.document.querySelector(selector), element);
      assert.equal(element.closest('[hidden]'), undefined); assert.equal(element.closest('[data-console-panel]'), undefined);
    }
    assert.equal(h.document.querySelectorAll('.console-nav').length, 1); assert.equal(h.document.querySelectorAll('#logout').length, 1);
    assert.equal(h.location.pathname, '/'); assert.deepEqual(h.fullNavigations, []);
  };
  selected('overview'); assert.equal(h.calls.length, 0, 'the default overview does not start workspace polling');
  for (const view of ['workspaces', 'devices', 'overview', ...views.slice(2), 'overview']) {
    const tab = tabs.find((item: any) => item.dataset.consoleView === view);
    const event = await tab.click(); await settle();
    assert.equal(event.defaultPrevented, true); selected(view);
    const reads = h.calls.length;
    await h.controller.refresh();
    if (view !== 'workspaces') { assert.equal(h.calls.length, reads); assert.equal(h.timers.size, 0); }
  }
  for (const id of ['consoleManageMenu', 'consoleWorkspaceHome', 'consoleWorkspaceLogout']) assert.equal(h.document.getElementById(id), undefined);
  assert.equal(h.document.querySelector('.console-workspace-nav'), undefined);
  assert.equal(h.document.querySelector('a[data-console-view="runtime"]'), undefined);
  const createToken = h.$('console-view-settings').querySelector('a[data-view-link]');
  assert.equal(createToken.getAttribute('href'), '#access');
  await tabs.at(-1).click(); await settle(); await createToken.click(); await settle(); selected('access');
  tabs[0].focus();
  for (const [key, view] of [['ArrowRight', 'workspaces'], ['ArrowRight', 'devices'], ['End', 'settings'], ['ArrowRight', 'overview'], ['ArrowLeft', 'settings'], ['Home', 'overview']]) {
    await h.document.activeElement.emit('keydown', { key }); await settle(); selected(view!);
    assert.equal(h.document.activeElement, tabs.find((tab: any) => tab.dataset.consoleView === view));
  }
  await tabs[1].click(); await settle(); await h.controller.openWorkspace([...h.works.keys()][0], scopeA); h.$('wsTitle').focus();
  h.shellController.showView('jobs'); await settle(); selected('jobs');
  assert.ok([h.$('console-view-jobs'), h.$('viewTitle')].includes(h.document.activeElement), 'leaving a workspace moves focus into the selected shell view');
  assert.equal(h.document.activeElement.closest('[hidden]'), undefined);
});

test('old Agent links redirect to Workspaces while management aliases and Overview defaults remain available', async t => {
  for (const [hash, view] of [['', 'overview'], ['#not-a-view', 'overview'], ['#__proto__', 'overview'], ['#constructor', 'overview'], ['#runtime', 'workspaces'], ['#console-view-runtime', 'workspaces'], ['#workspaces', 'workspaces'], ['#devices-section', 'devices'], ['#jobs-section', 'jobs'], ['#access-section', 'access'], ['#audit-section', 'activity'], ['#audit', 'activity']]) {
    await t.test(hash || '/', async t => {
      const h = await harness(t, [work()], true, '', hash);
      assert.equal(h.shellController.view, view); assert.equal(h.location.hash, `#${view}`); assert.equal(h.$(`console-view-${view}`).hidden, false);
      assert.equal(h.managementVisibility.at(-1), ['devices', 'jobs', 'settings'].includes(view!)); assert.deepEqual(h.fullNavigations, []);
      await h.hashchange('#runtime');
      assert.equal(h.shellController.view, 'workspaces'); assert.equal(h.document.title, '工作空间 · HomeAgent'); assert.equal(h.managementVisibility.at(-1), false);
      await h.hashchange('#unknown');
      assert.equal(h.shellController.view, 'overview'); assert.equal(h.document.title, '设备总览 · HomeAgent'); assert.equal(h.managementVisibility.at(-1), false);
      assert.deepEqual(h.fullNavigations, []);
    });
  }
});

test('workspace query restoration, opening and scope management remain inside the original shell', async t => {
  const owner = completed(), search = `?layout=compact&work=${owner.id}`;
  const h = await harness(t, [owner], true, search);
  assert.equal(h.shellController.view, 'overview'); assert.equal(h.calls.length, 0);
  await h.document.querySelector('.console-nav').querySelector('[data-console-view="workspaces"]').click(); await settle();
  assert.equal(h.location.hash, '#workspaces'); assert.equal(h.$('wsDetail').hidden, false); assert.equal(h.$('wsTitle').textContent, owner.title);
  assert.equal(new URLSearchParams(h.location.search).get('work'), owner.id); assert.equal(new URLSearchParams(h.location.search).get('layout'), 'compact');
  const frame = h.$('wsArtifactContent').querySelector('iframe'); assert.ok(frame);
  await h.document.querySelector('.console-nav').querySelector('[data-console-view="jobs"]').click(); await settle();
  assert.equal(h.location.search, search); assert.equal(h.managementVisibility.at(-1), true);
  await h.document.querySelector('.console-nav').querySelector('[data-console-view="workspaces"]').click(); await settle();
  assert.equal(h.$('wsArtifactContent').querySelector('iframe'), frame); assert.equal(h.$('wsDetail').hidden, false);
  await h.$('wsBack').click(); await settle(); assert.equal(h.location.search, '?layout=compact'); assert.equal(h.location.hash, '#workspaces');
  await h.key(`open:${owner.id}`).click(); await settle(); assert.equal(new URLSearchParams(h.location.search).get('work'), owner.id);
  const reloaded = await harness(t, [owner], true, h.location.search, '#workspaces');
  assert.equal(reloaded.$('wsDetail').hidden, false); assert.equal(reloaded.$('wsTitle').textContent, owner.title); assert.equal(reloaded.location.hash, '#workspaces');
  await h.$('wsManageScopes').click(); await settle();
  assert.equal(h.shellController.view, 'devices'); assert.equal(h.location.hash, '#devices'); assert.equal(h.document.title, '设备与项目 · HomeAgent');
  assert.equal(h.$('console-view-devices').hidden, false); assert.equal(h.$('console-view-workspaces').hidden, true); assert.equal(h.managementVisibility.at(-1), true);
  assert.deepEqual(h.scopeFormRequests, ['runtimeManageScopes']); assert.deepEqual(h.fullNavigations, []);
});

test('overview card click, filter clearing, delivery option summaries, keyboard submit and drawer backdrop close work together', async t => {
  const ready = completed(), pending = work({ title: 'Draft notes', scopeKey: scopeB, status: 'blocked' });
  pending.decisions = [decision(pending)];
  const h = await harness(t, [ready, pending]);
  assert.equal(h.$('wsClearFilter').hidden, true);
  assert.equal(h.$('wsFilterMenu').classList.contains('is-active'), false);
  await h.fill('wsSearch', 'Draft');
  assert.equal(h.$('wsClearFilter').hidden, false);
  assert.equal(h.$('wsFilterMenu').classList.contains('is-active'), true);
  assert.match(h.$('wsFilterMenuSummary').textContent, /已筛选/);
  assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 1);
  await h.$('wsClearFilter').click();
  assert.equal(h.$('wsSearch').value, '');
  assert.equal(h.$('wsClearFilter').hidden, true);
  assert.equal(h.$('wsWorkList').querySelectorAll('.ws-work-card').length, 2);

  const cards = h.$('wsWorkList').querySelectorAll('.ws-work-card');
  const readyCard = cards.find((card: any) => card.textContent.includes(ready.title));
  assert.ok(readyCard);
  await readyCard.querySelector('h3').click(); await settle();
  assert.equal(h.$('wsDetail').hidden, false);
  assert.equal(h.$('wsTitle').textContent, ready.title);
  assert.match(h.$('wsDetailMeta').textContent, /第 1 版要求/);
  assert.equal(h.$('wsArtifactQuickOpen').hidden, false);
  assert.match(h.$('wsArtifactQuickOpen').href, new RegExp(ready.artifacts[0].id));

  await h.$('wsOpenContext').click();
  assert.equal(h.$('wsContextDrawer').open, true);
  h.$('wsContextDrawer').getBoundingClientRect = () => ({ left: 400, right: 980, top: 0, bottom: 800, width: 580, height: 800 });
  await h.$('wsContextDrawer').emit('click', { target: h.$('wsContextDrawer'), clientX: 120, clientY: 200 });
  assert.equal(h.$('wsContextDrawer').open, false);

  await h.$('wsBack').click(); await settle();
  Object.assign(h.runtime.scopeEngines[0], { planningAvailable: true, reviewHarnesses: ['claude'] });
  await h.controller.refresh();
  await h.$('wsNew').click();
  await h.fill('wsGoal', 'Ship polished docs');
  await h.$('wsGoal').emit('keydown', { key: 'Enter', ctrlKey: true, target: h.$('wsGoal') });
  assert.equal(h.$('wsStartConfirmStep').hidden, false);
  assert.match(h.$('wsDeliverySummary').textContent, /标准单路执行/);
  h.$('wsAutoPlan').checked = true; await h.$('wsAutoPlan').emit('change');
  h.$('wsStartReviewer').value = 'claude'; await h.$('wsStartReviewer').emit('change');
  assert.match(h.$('wsDeliverySummary').textContent, /自动分工.*独立复核（claude）/);
});

test('view and stylesheet provide isolated accessible mobile controls without executable data insertion', async () => {
  assert.equal(typeof (await import('../public/workspace.js')).createWorkspaceConsole, 'function');
  const [controller, model, css] = await Promise.all(['public/workspace.js', 'public/workspace-model.js', 'public/workspace.css'].map(source));
  assert.match(workspaceView, /id="console-view-workspaces"[^>]*data-console-panel="workspaces"[^>]*hidden/);
  const ids = [...workspaceView.matchAll(/\bid="([^"]+)"/g)].map(item => item[1]); assert.equal(new Set(ids).size, ids.length);
  const controls = [...workspaceView.matchAll(/<(?:input|select|textarea)\b[^>]*id="([^"]+)"[^>]*>/g)];
  for (const control of controls) assert.ok(workspaceView.includes(`for="${control[1]}"`), control[1]);
  assert.doesNotMatch(controller + model, /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|\bsrcdoc\b|\bfetch\(/);
  assert.doesNotMatch(workspaceView, /\son[a-z]+\s*=|\sstyle\s*=|<script/);
  assert.match(css, /@media \(max-width: 600px\)/); assert.match(css, /min-height: 44px/); assert.match(css, /:focus-visible/); assert.match(css, /prefers-reduced-motion/);
  assert.doesNotMatch(css, /https?:|@import|url\(/);
});
