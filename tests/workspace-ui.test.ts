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
