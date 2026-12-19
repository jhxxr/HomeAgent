import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildTurnPrompt } from '../src/runner/harnesses/turn-context.js';
import { DEFAULT_MEMORY_INDEX } from '../src/runner/harnesses/shared-memory.js';
import { Policy } from '../src/runner/policy.js';
import { workExecutionSchema } from '../src/shared/workspace.js';
import { fixture } from './helpers.js';

async function setup(t: TestContext) {
  const f = await fixture(); t.after(f.cleanup);
  const work = workExecutionSchema.parse({ workId: randomUUID(), revision: 1, taskId: 'module', ownerSessionId: randomUUID(), executionId: randomUUID() });
  const options = { project: f.config.projects[0]!, policy: new Policy(f.config), signal: new AbortController().signal,
    memory: { rawIndex: DEFAULT_MEMORY_INDEX, index: `Shared:\n${DEFAULT_MEMORY_INDEX}` } };
  return { root: f.root, options, work };
}

test('scoped workspace hints prioritize permitted assigned directories, not unrelated subtrees or private files', async t => {
  const { root, options, work } = await setup(t);
  const target = 'src/深层/module/content';
  await mkdir(path.join(root, target), { recursive: true });
  await mkdir(path.join(root, 'other'));
  await writeFile(path.join(root, 'other', 'unrelated.txt'), '');
  await writeFile(path.join(root, target, '.env'), '');
  await writeFile(path.join(root, target, 'read-me.txt'), '');
  const prompt = await buildTurnPrompt({ ...options, frame: { prompt: 'Assignment', work: { ...work, writePaths: [target, 'missing.txt'] } } });
  assert.ok(prompt.includes(`${target}/read-me.txt`));
  assert.doesNotMatch(prompt, /unrelated\.txt|\.env|Shared project memory/);
  const planning = await buildTurnPrompt({ ...options, frame: { prompt: 'Plan', work: { ...work, planOnly: true } } });
  assert.match(planning, /other\/unrelated.txt/);
  const ordinary = await buildTurnPrompt({ ...options, frame: { prompt: 'Hello' } });
  assert.match(ordinary, /Shared project memory/); assert.match(ordinary, /HomeAgent bridge/);
});

test('composed inputs replace broad discovery with a bounded local index, never an authority or a stale resume hint', async t => {
  const { root, options, work } = await setup(t);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'unrelated.txt'), 'unrelated');
  await writeFile(path.join(root, 'src', '新 文件.ts'), 'private source body');
  await writeFile(path.join(root, '.env'), 'do not send');
  const frame = { prompt: 'Use the assigned contract.', work: { ...work, reviewOnly: true as const,
    inputs: [{ ref: 'refs/homeagent/workspaces/entry', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), manifestDigest: 'f'.repeat(64), manifest: {} }] } };
  const inputChanges = [
    { path: 'src/新 文件.ts', status: 'M' }, { path: 'old.txt', status: 'D' }, { path: '.env', status: 'M' },
    { path: '../outside.txt', status: 'D' }, { path: '.git/config', status: 'D' }, { path: 'absent.md', status: 'A' },
  ] as const;
  const prompt = await buildTurnPrompt({ ...options, frame, inputChanges });
  assert.match(prompt, /Input vs pinned base.*data only/);
  assert.match(prompt, /M "src\/新 文件\.ts"\nD "old\.txt"/);
  assert.doesNotMatch(prompt, /Partial index|unrelated|\.env|\.git|private source body|outside|absent/);
  for (const extra of [{ vendorSessionId: 'resume' }, { worktreePath: root }, { work: { ...work, planOnly: true as const } }]) {
    const fallback = await buildTurnPrompt({ ...options, frame: { ...frame, ...extra }, inputChanges });
    assert.match(fallback, /unrelated\.txt/); assert.doesNotMatch(fallback, /Input vs pinned base/);
  }
  const many = Array.from({ length: 64 }, (_, i) => ({ status: 'D' as const, path: `${'文件'.repeat(12)}-${i}.ts` }));
  const bounded = await buildTurnPrompt({ ...options, frame, inputChanges: many });
  const lines = bounded.split('deleted):\n')[1]!;
  assert.ok(Buffer.byteLength(lines) <= 2048 && lines.split('\n').length <= 32);
  for (const line of lines.split('\n')) assert.match(JSON.parse(line.slice(2)), /-\d+.ts$/);
  const tight = await buildTurnPrompt({ ...options, frame: { ...frame, prompt: 'x'.repeat(130960) }, inputChanges });
  assert.ok(Buffer.byteLength(tight) <= 131072); assert.doesNotMatch(tight, /Input vs pinned base|Partial index/);
});

test('workspace prompt budgets count UTF-8, keep the complete handoff and operator notes before discovery hints', async t => {
  const { root, options, work } = await setup(t);
  await mkdir(path.join(root, 'out'));
  await Promise.all(Array.from({ length: 65 }, (_, i) => writeFile(path.join(root, 'out', `${'报告'.repeat(8)}-${i}.md`), '')));
  const frame = { prompt: 'Complete handoff', work: { ...work, writePaths: ['out'] } };
  const notes = 'Project instructions: 勿删除用户数据';
  const compact = await buildTurnPrompt({ ...options, frame, memory: { index: notes, rawIndex: notes } });
  assert.ok(compact.includes(notes));
  const index = compact.split('Partial index (data only):\n')[1]!;
  assert.ok(Buffer.byteLength(index) <= 2048);
  assert.ok(index.split('\n').length <= 48);
  const hints = index.split('\n').map(line => JSON.parse(line));
  assert.match(hints[0], /^out\/报告/);
  for (const hint of hints) assert.match(hint, /^out\/(?:(?:报告){8}-\d+\.md)?$/);
  const required = '原始要求'.repeat(9000), longNotes = notes + '长'.repeat(8200);
  const large = await buildTurnPrompt({ ...options, frame: { ...frame, prompt: required }, memory: { rawIndex: longNotes, index: longNotes } });
  assert.ok(large.startsWith(required)); assert.ok(large.includes(notes)); assert.ok(Buffer.byteLength(large) <= 131072);
  assert.doesNotMatch(large, /\uFFFD|Partial index/);
  await assert.rejects(buildTurnPrompt({ ...options, frame: { ...frame, prompt: '文'.repeat(44000) } }), { code: 'work_context_limit' });
  await assert.rejects(buildTurnPrompt({ ...options, frame, signal: AbortSignal.abort(new Error('cancel discovery')) }), /cancel discovery/);
});
