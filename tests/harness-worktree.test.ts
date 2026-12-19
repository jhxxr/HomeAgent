import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, chmod, link, realpath } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { prepareWorktree } from '../src/runner/harnesses/worktree-manager.js';
import { ensureSharedMemory, readSharedMemory, recordRecentAlert, writeSharedMemory } from '../src/runner/harnesses/shared-memory.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function repository(t: { after(fn: () => void | Promise<void>): void }, name = 'project') {
  // Windows CI TEMP can be an 8.3 alias, so keep the fixture on its canonical path.
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'homeagent-harness-worktree-')));
  const root = path.join(directory, name);
  const stateDir = path.join(directory, 'runner-state');
  await mkdir(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'HomeAgent Test');
  git(root, 'config', 'user.email', 'homeagent-test@example.invalid');
  await writeFile(path.join(root, 'README.md'), 'committed base\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-m', 'Initial fixture');
  const originalBranch = git(root, 'branch', '--show-current');
  t.after(async () => {
    assert.ok(path.resolve(directory).startsWith(await realpath(os.tmpdir()) + path.sep));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, root, stateDir, originalBranch };
}

test('creates one real session worktree without changing a dirty primary worktree; resume is registry-bound', async t => {
  const f = await repository(t);
  await writeFile(path.join(f.root, 'uncommitted.txt'), 'keep this user edit\n');
  const sessionId = randomUUID();
  const prepared = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true });
  assert.notEqual(prepared.worktreePath, f.root);
  assert.equal(prepared.branchName, `ha/${sessionId}`);
  assert.equal(git(f.root, 'branch', '--show-current'), f.originalBranch);
  assert.equal(await readFile(path.join(f.root, 'uncommitted.txt'), 'utf8'), 'keep this user edit\n');
  assert.equal((await readFile(path.join(prepared.worktreePath, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'), 'committed base\n');
  await assert.rejects(readFile(path.join(prepared.worktreePath, 'uncommitted.txt'), 'utf8'), { code: 'ENOENT' });

  const again = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true });
  assert.deepEqual(again, prepared);
  const resumed = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true, resumePath: prepared.worktreePath });
  assert.deepEqual(resumed, prepared);

  await writeFile(path.join(prepared.worktreePath, 'agent-change.txt'), 'uncommitted work\n');
  await writeFile(path.join(prepared.worktreePath, 'README.md'), 'staged agent changes\n');
  git(prepared.worktreePath, 'add', 'README.md');
  const status = git(prepared.worktreePath, 'status', '--porcelain=v1', '--untracked-files=all');
  const staged = git(prepared.worktreePath, 'diff', '--cached');
  assert.deepEqual(await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true, resumePath: prepared.worktreePath }), prepared);
  assert.equal(await readFile(path.join(prepared.worktreePath, 'agent-change.txt'), 'utf8'), 'uncommitted work\n');
  assert.equal(git(prepared.worktreePath, 'status', '--porcelain=v1', '--untracked-files=all'), status);
  assert.equal(git(prepared.worktreePath, 'diff', '--cached'), staged);

  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true, resumePath: prepared.worktreePath }), /not registered|does not belong/i);
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true, resumePath: f.root }), /does not match|registered/i);
});

test('parallel session preparation is serialized and branch conflicts never reuse another branch', async t => {
  const f = await repository(t);
  const sessionId = randomUUID();
  const [first, second] = await Promise.all([
    prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }),
    prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }),
  ]);
  assert.deepEqual(first, second);
  const branch = randomUUID();
  git(f.root, 'branch', branch);
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true, branchName: branch }), /already exists/i);
  assert.equal(git(f.root, 'branch', '--show-current'), f.originalBranch);
});

test('automatic worktree creation never runs repository checkout hooks', async t => {
  const f = await repository(t);
  const hooks = path.join(f.root, '.git', 'hooks');
  const marker = path.join(f.directory, 'hook-executed');
  const hook = path.join(hooks, 'post-checkout');
  await writeFile(hook, '#!/bin/sh\nprintf "hook ran" > "$HOMEAGENT_TEST_HOOK_MARKER"\n');
  await chmod(hook, 0o755);
  git(f.root, 'config', 'core.hooksPath', hooks.replace(/\\/g, '/'));
  const previous = process.env.HOMEAGENT_TEST_HOOK_MARKER;
  process.env.HOMEAGENT_TEST_HOOK_MARKER = marker;
  try {
    // Confirm the fixture hook can execute, then remove only its known marker.
    git(f.root, 'checkout', f.originalBranch);
    assert.equal(await readFile(marker, 'utf8'), 'hook ran');
    await rm(marker);
    await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_TEST_HOOK_MARKER;
    else process.env.HOMEAGENT_TEST_HOOK_MARKER = previous;
  }
});

test('automatic checkout does not execute repository smudge filters', async t => {
  const f = await repository(t);
  const marker = path.join(f.directory, 'filter-executed');
  const script = path.join(f.directory, 'smudge.cjs');
  await writeFile(script, 'const fs = require("node:fs"); fs.writeFileSync(process.env.HOMEAGENT_TEST_FILTER_MARKER, "filter ran"); process.stdout.write(fs.readFileSync(0));\n');
  await writeFile(path.join(f.root, '.gitattributes'), 'README.md filter=fixture\n');
  git(f.root, 'add', '.gitattributes');
  git(f.root, 'commit', '-m', 'Filtered fixture');
  git(f.root, 'config', 'filter.fixture.smudge', `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`);
  git(f.root, 'config', 'filter.fixture.clean', 'cat');
  git(f.root, 'config', 'filter.fixture.required', 'true');
  const previous = process.env.HOMEAGENT_TEST_FILTER_MARKER;
  process.env.HOMEAGENT_TEST_FILTER_MARKER = marker;
  try {
    await rm(path.join(f.root, 'README.md'));
    git(f.root, 'checkout-index', '--force', '--all');
    assert.equal(await readFile(marker, 'utf8'), 'filter ran');
    await rm(marker);
    const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    assert.equal((await readFile(path.join(worktree.worktreePath, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'), 'committed base\n');
  } finally {
    if (previous === undefined) delete process.env.HOMEAGENT_TEST_FILTER_MARKER;
    else process.env.HOMEAGENT_TEST_FILTER_MARKER = previous;
  }
});

test('non-isolated mode is exactly the project root and never switches its branch', async t => {
  const f = await repository(t);
  const direct = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: false });
  assert.deepEqual(direct, { worktreePath: f.root, branchName: f.originalBranch });
  assert.deepEqual(await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: false, resumePath: f.root }), direct);
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: false, resumePath: path.dirname(f.root) }), /exact project root/i);
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: false, branchName: 'different' }), /cannot change branches/i);
  assert.equal(git(f.root, 'branch', '--show-current'), f.originalBranch);
});

test('isolated target cannot be nested under the primary project root', async t => {
  const f = await repository(t);
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.root, sessionId: randomUUID(), isolated: true }), /outside the primary project root/);
  assert.equal(git(f.root, 'branch', '--show-current'), f.originalBranch);
});

test('refuses unsafe resume/state symlinks and Git errors without touching the repository', async t => {
  const f = await repository(t);
  const sessionId = randomUUID();
  const prepared = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true });
  const alias = path.join(f.directory, 'resume-alias');
  try { await symlink(prepared.worktreePath, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return; throw error; }
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true, resumePath: alias }), /real registered worktree/i);
  await assert.rejects(prepareWorktree({ projectRoot: path.join(f.directory, 'missing'), stateDir: f.stateDir, sessionId: randomUUID(), isolated: true }), /ENOENT|Git/i);
  assert.equal(git(f.root, 'branch', '--show-current'), f.originalBranch);
});

test('initializes, injects and bounds the three shared memory files without overwriting agent instructions', async t => {
  const f = await repository(t);
  const userInstructions = '# User-owned instructions\nDo not rewrite.\n';
  await writeFile(path.join(f.root, 'AGENTS.md'), userInstructions);
  await writeFile(path.join(f.root, 'CLAUDE.md'), userInstructions);
  const initial = await ensureSharedMemory(f.root);
  assert.match(initial.index, /Shared project memory/);
  assert.equal(initial.rawIndex, await readFile(path.join(f.root, '.homeagent', 'MEMORY.md'), 'utf8'));
  await writeSharedMemory(f.root, 'MEMORY.md', '# Durable memory\nRun the focused suite before commit.\n');
  await writeSharedMemory(f.root, 'env-gotchas.md', '# Environment\nUse the checked-in venv.\n');
  await writeSharedMemory(f.root, 'recent-alerts.md', '[]\n');

  const sessionId = randomUUID();
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true });
  const injected = await ensureSharedMemory(worktree.worktreePath);
  assert.match(injected.index, /Run the focused suite/);
  assert.equal(await readSharedMemory(worktree.worktreePath), '# Durable memory\nRun the focused suite before commit.\n');
  assert.equal(await readSharedMemory(worktree.worktreePath, 'env-gotchas.md'), '# Environment\nUse the checked-in venv.\n');
  assert.equal(await readSharedMemory(worktree.worktreePath, 'recent-alerts.md'), '[]\n');
  assert.equal(await readFile(path.join(f.root, 'AGENTS.md'), 'utf8'), userInstructions);
  assert.equal(await readFile(path.join(f.root, 'CLAUDE.md'), 'utf8'), userInstructions);

  const before = await readSharedMemory(worktree.worktreePath);
  await assert.rejects(writeSharedMemory(worktree.worktreePath, 'MEMORY.md', Array.from({ length: 201 }, (_, i) => `Line ${i}`).join('\n')), /200 lines/);
  await assert.rejects(writeSharedMemory(worktree.worktreePath, 'MEMORY.md', 'x'.repeat(25 * 1024 + 1)), /bytes/);
  assert.equal(await readSharedMemory(worktree.worktreePath), before);
});

test('shared-memory paths reject symlinks and recent alerts roll forward on a 48-hour window', async t => {
  const f = await repository(t);
  await ensureSharedMemory(f.root);
  const outside = path.join(f.directory, 'outside.md');
  await writeFile(outside, 'must remain untouched\n');
  const target = path.join(f.root, '.homeagent', 'env-gotchas.md');
  await rm(target);
  try { await symlink(outside, target, 'file'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return; throw error; }
  await assert.rejects(readSharedMemory(f.root, 'env-gotchas.md'), /unsafe shared memory/i);
  await assert.rejects(writeSharedMemory(f.root, 'env-gotchas.md', 'overwrite'), /unsafe shared memory/i);
  assert.equal(await readFile(outside, 'utf8'), 'must remain untouched\n');
  await rm(target);
  await writeSharedMemory(f.root, 'env-gotchas.md', '# Environment\n');

  const now = Date.now();
  await recordRecentAlert(f.root, { fingerprint: 'old-alert', level: 'warn', title: 'Old', body: 'Expired', createdAt: now - 49 * 3600000 });
  await recordRecentAlert(f.root, { fingerprint: 'current-alert', level: 'critical', title: 'Current', body: 'Still relevant', createdAt: now });
  const alerts = JSON.parse(await readSharedMemory(f.root, 'recent-alerts.md')) as Array<{ fingerprint: string }>;
  assert.deepEqual(alerts.map(item => item.fingerprint), ['current-alert']);
});

test('existing isolated worktrees share updated memory and environment notes, including native CLI edits', async t => {
  const f = await repository(t);
  const first = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
  const second = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
  assert.match((await ensureSharedMemory(first.worktreePath, { initialIndex: '# Server seed\n' })).index, /Server seed/);
  assert.match((await ensureSharedMemory(second.worktreePath, { initialIndex: '# Stale Server mirror\n' })).index, /Server seed/);

  await writeSharedMemory(first.worktreePath, 'MEMORY.md', '# Written by Claude\nUse the focused suite.\n');
  assert.match(await readSharedMemory(second.worktreePath), /Written by Claude/);
  assert.match((await ensureSharedMemory(second.worktreePath, { initialIndex: '# Stale Server mirror\n' })).index, /Written by Claude/);
  assert.match(await readFile(path.join(second.worktreePath, '.homeagent', 'MEMORY.md'), 'utf8'), /Written by Claude/);

  // CLI tools write ordinary worktree files rather than calling our TypeScript API.
  await writeFile(path.join(second.worktreePath, '.homeagent', 'env-gotchas.md'), '# Learned by Codex\nUse UTF-8.\n');
  await readSharedMemory(second.worktreePath); // The Runtime's end-of-turn index read publishes all notes.
  assert.match(await readSharedMemory(first.worktreePath, 'env-gotchas.md'), /Learned by Codex/);
  assert.match(await readSharedMemory(f.root), /Written by Claude/);
  assert.match(await readSharedMemory(f.root, 'env-gotchas.md'), /Learned by Codex/);

  await Promise.all(Array.from({ length: 4 }, (_, index) => recordRecentAlert(index % 2 ? first.worktreePath : second.worktreePath, {
    fingerprint: `alert-${index}`, level: 'warn', title: `Alert ${index}`, body: 'Keep concurrent entries',
  })));
  const rows = JSON.parse(await readSharedMemory(f.root, 'recent-alerts.md')) as Array<{ fingerprint: string }>;
  assert.deepEqual(rows.map(row => row.fingerprint).sort(), ['alert-0', 'alert-1', 'alert-2', 'alert-3']);
});

test('memory conflicts preserve both native edits and reject implicit overwrites', async t => {
  const f = await repository(t);
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
  await ensureSharedMemory(worktree.worktreePath);
  const local = path.join(worktree.worktreePath, '.homeagent', 'MEMORY.md');
  const primary = path.join(f.root, '.homeagent', 'MEMORY.md');
  await writeFile(local, '# Local unsynchronized edit\n');
  await writeSharedMemory(f.root, 'MEMORY.md', '# Primary concurrent edit\n');
  await assert.rejects(ensureSharedMemory(worktree.worktreePath), /conflict/i);
  await assert.rejects(writeSharedMemory(worktree.worktreePath, 'MEMORY.md', 'overwrite'), /conflict/i);
  assert.equal(await readFile(local, 'utf8'), '# Local unsynchronized edit\n');
  assert.equal(await readFile(primary, 'utf8'), '# Primary concurrent edit\n');
});

test('shared memory enforces read/write UTF-8 byte and line limits and rejects hardlinks', async t => {
  const f = await repository(t);
  await ensureSharedMemory(f.root);
  const maximum = '中'.repeat(8533) + 'x'; // Exactly 25 KiB in UTF-8.
  await writeSharedMemory(f.root, 'MEMORY.md', maximum);
  assert.equal(await readSharedMemory(f.root), maximum);
  await assert.rejects(writeSharedMemory(f.root, 'MEMORY.md', maximum + 'x'), /bytes/);
  for (const ending of ['\n', '\r\n', '\r']) {
    const lines = Array.from({ length: 200 }, () => 'line').join(ending) + ending;
    await writeSharedMemory(f.root, 'MEMORY.md', lines);
    assert.equal(await readSharedMemory(f.root), lines);
    await assert.rejects(writeSharedMemory(f.root, 'MEMORY.md', lines + 'extra'), /200 lines/);
  }
  const index = path.join(f.root, '.homeagent', 'MEMORY.md');
  await writeFile(index, 'x'.repeat(25 * 1024 + 1));
  await assert.rejects(readSharedMemory(f.root), /bytes/);
  await writeFile(index, 'line\n'.repeat(201));
  await assert.rejects(readSharedMemory(f.root), /200 lines/);
  await writeFile(index, 'valid');
  const outside = path.join(f.directory, 'hardlinked-note.md');
  await writeFile(outside, 'keep the linked note\n');
  const note = path.join(f.root, '.homeagent', 'env-gotchas.md');
  await rm(note);
  await link(outside, note);
  await assert.rejects(readSharedMemory(f.root, 'env-gotchas.md'), /unsafe shared memory/i);
  await assert.rejects(writeSharedMemory(f.root, 'env-gotchas.md', 'replace'), /unsafe shared memory/i);
  assert.equal(await readFile(outside, 'utf8'), 'keep the linked note\n');
});

test('Unicode repository paths use unquoted Git worktree records for resume and shared notes', async t => {
  const f = await repository(t, '项目 workspace');
  const sessionId = randomUUID(), stateDir = path.join(f.directory, '运行 状态');
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir, sessionId, isolated: true });
  await ensureSharedMemory(worktree.worktreePath);
  await writeSharedMemory(worktree.worktreePath, 'env-gotchas.md', '# 路径\n保留 UTF-8。\n');
  assert.equal(await readSharedMemory(f.root, 'env-gotchas.md'), '# 路径\n保留 UTF-8。\n');
  assert.deepEqual(await prepareWorktree({ projectRoot: f.root, stateDir, sessionId, isolated: true }), worktree);
});

test('resume rejects a foreign Git directory even when the path and branch still match', async t => {
  const f = await repository(t), foreign = await repository(t);
  const sessionId = randomUUID();
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true });
  git(foreign.root, 'branch', '-m', worktree.branchName);
  const marker = path.join(worktree.worktreePath, '.git');
  const original = await readFile(marker, 'utf8');
  await rm(marker, { force: true });
  await writeFile(marker, `gitdir: ${path.join(foreign.root, '.git').replace(/\\/g, '/')}\n`);
  try {
    await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }), /Git directory|repository|worktree.*changed/i);
  } finally { await rm(marker, { force: true }); await writeFile(marker, original); }
});

test('state paths reject links in ancestor components before creating directories', async t => {
  const f = await repository(t);
  const outside = path.join(f.directory, 'outside-state');
  await mkdir(outside);
  const alias = path.join(f.directory, 'state-alias');
  try { await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Symlinks are unavailable'); return; } throw error; }
  await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: path.join(alias, 'new-state'), sessionId: randomUUID(), isolated: true }), /symbolic.link|unsafe|real directory/i);
  await assert.rejects(readFile(path.join(outside, 'new-state', 'marker')), { code: 'ENOENT' });
  await assert.rejects(import('node:fs/promises').then(fs => fs.lstat(path.join(outside, 'new-state'))), { code: 'ENOENT' });
});

test('failed Git worktree creation releases its new branch so the session can retry', async t => {
  const f = await repository(t);
  const sessionId = randomUUID(), branchName = `ha/${sessionId}`;
  const blocked = path.join(f.root, '.git', 'worktrees');
  await writeFile(blocked, 'preserve this blocking file\n');
  const options = { projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true };
  await assert.rejects(prepareWorktree(options), /Git.*failed/i);
  assert.equal(await readFile(blocked, 'utf8'), 'preserve this blocking file\n');
  assert.equal(git(f.root, 'branch', '--list', branchName), '', 'a failed creation must not strand the new branch');
  assert.deepEqual(await readdir(path.join(f.stateDir, 'homeagent-worktrees')), [], 'no lock, registration or temporary file may survive failure');
  await rm(blocked);
  assert.equal((await prepareWorktree(options)).branchName, branchName);
});

test('registration storage failure rolls back only the new clean worktree and permits retry', async t => {
  const f = await repository(t);
  const sessionId = randomUUID(), branchName = `ha/${sessionId}`;
  const key = createHash('sha256').update(sessionId).digest('hex');
  const registryPath = path.join(f.stateDir, 'homeagent-worktrees', `${key}.json`);
  const worktreePath = path.join(f.stateDir, 'worktrees', key);
  const rename = fs.rename;
  const injected = t.mock.method(fs, 'rename', async (source: Parameters<typeof fs.rename>[0], destination: Parameters<typeof fs.rename>[1]) => {
    if (destination === registryPath) throw Object.assign(new Error('Registration storage is unavailable'), { code: 'EACCES' });
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }), /storage is unavailable/);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(git(f.root, 'branch', '--list', branchName), '');
  await assert.rejects(fs.lstat(worktreePath), { code: 'ENOENT' });
  assert.deepEqual(await readdir(path.dirname(registryPath)), []);
  assert.equal((await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true })).branchName, branchName);
});

test('cancellation after checkout rolls back the unregistered worktree without reusing the aborted signal', async t => {
  const f = await repository(t);
  const sessionId = randomUUID(), branchName = `ha/${sessionId}`;
  const key = createHash('sha256').update(sessionId).digest('hex');
  const worktreePath = path.join(f.stateDir, 'worktrees', key);
  const controller = new AbortController(), reason = new Error('Cancelled after checkout');
  const realpath = fs.realpath;
  const injected = t.mock.method(fs, 'realpath', async (filename: Parameters<typeof fs.realpath>[0]) => {
    if (filename === worktreePath) controller.abort(reason);
    return realpath(filename);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true, signal: controller.signal }), error => error === reason);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(git(f.root, 'branch', '--list', branchName), '');
  await assert.rejects(fs.lstat(worktreePath), { code: 'ENOENT' });
  assert.deepEqual(await readdir(path.join(f.stateDir, 'homeagent-worktrees')), []);
  assert.equal((await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true })).branchName, branchName);
});

test('rollback preserves ignored user files added before a registration failure', async t => {
  const f = await repository(t);
  await writeFile(path.join(f.root, '.git', 'info', 'exclude'), 'ignored-user-data.txt\n');
  const sessionId = randomUUID(), branchName = `ha/${sessionId}`;
  const key = createHash('sha256').update(sessionId).digest('hex');
  const registryPath = path.join(f.stateDir, 'homeagent-worktrees', `${key}.json`);
  const worktreePath = path.join(f.stateDir, 'worktrees', key);
  const userFile = path.join(worktreePath, 'ignored-user-data.txt');
  const rename = fs.rename;
  const injected = t.mock.method(fs, 'rename', async (source: Parameters<typeof fs.rename>[0], destination: Parameters<typeof fs.rename>[1]) => {
    if (destination === registryPath) {
      await writeFile(userFile, 'preserve ignored user data\n');
      throw new Error('Registration storage is unavailable');
    }
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }), /storage is unavailable.*Preserving.*user changes/);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(userFile, 'utf8'), 'preserve ignored user data\n');
  assert.equal(git(worktreePath, 'status', '--porcelain=v1'), '', 'ordinary status would hide the ignored user file');
  assert.equal(git(worktreePath, 'branch', '--show-current'), branchName);
  assert.deepEqual(await readdir(path.dirname(registryPath)), []);
});

test('failed worktree validation never rolls back through a substituted foreign Git directory', async t => {
  const f = await repository(t), foreign = await repository(t);
  const sessionId = randomUUID(), branchName = `ha/${sessionId}`;
  const key = createHash('sha256').update(sessionId).digest('hex');
  const worktreePath = path.join(f.stateDir, 'worktrees', key);
  const foreignMarker = `gitdir: ${path.join(foreign.root, '.git').replace(/\\/g, '/')}\n`;
  const realpath = fs.realpath;
  let substituted = false;
  const injected = t.mock.method(fs, 'realpath', async (filename: Parameters<typeof fs.realpath>[0]) => {
    if (filename === worktreePath && !substituted) {
      substituted = true;
      await rm(path.join(worktreePath, '.git'));
      await writeFile(path.join(worktreePath, '.git'), foreignMarker);
    }
    return realpath(filename);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId, isolated: true }), /Git directory belongs to a different repository/);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(substituted);
  assert.equal(await readFile(path.join(worktreePath, '.git'), 'utf8'), foreignMarker);
  assert.equal(await readFile(path.join(foreign.root, 'README.md'), 'utf8'), 'committed base\n');
  assert.equal(git(foreign.root, 'branch', '--show-current'), foreign.originalBranch);
  assert.equal(git(f.root, 'branch', '--list', branchName), `+ ${branchName}`);
  assert.deepEqual(await readdir(path.join(f.stateDir, 'homeagent-worktrees')), []);
});

test('shared memory rejects a redirected primary worktree before creating anything outside the repository', async t => {
  const f = await repository(t), foreign = await repository(t);
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
  git(f.root, 'config', 'core.worktree', foreign.root.replace(/\\/g, '/'));
  try {
    await assert.rejects(ensureSharedMemory(worktree.worktreePath), /primary.*worktree|Git.*repository|Git.*directory/i);
    await assert.rejects(fs.lstat(path.join(foreign.root, '.homeagent')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(worktree.worktreePath, '.homeagent')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(f.root, '.homeagent')), { code: 'ENOENT' });
  } finally { git(f.root, 'config', '--unset', 'core.worktree'); }
});

test('a later invalid shared note cannot partially publish earlier native edits or synchronization state', async t => {
  const f = await repository(t);
  const worktree = await prepareWorktree({ projectRoot: f.root, stateDir: f.stateDir, sessionId: randomUUID(), isolated: true });
  await ensureSharedMemory(worktree.worktreePath);
  const local = path.join(worktree.worktreePath, '.homeagent');
  const primary = path.join(f.root, '.homeagent');
  const before = await readFile(path.join(primary, 'MEMORY.md'), 'utf8');
  const state = await readFile(path.join(local, '.ha-memory-sync.json'), 'utf8');
  await writeFile(path.join(local, 'MEMORY.md'), '# Native edit awaiting publication\n');
  await writeFile(path.join(local, 'env-gotchas.md'), 'x'.repeat(64 * 1024 + 1));
  await assert.rejects(ensureSharedMemory(worktree.worktreePath), /bytes/);
  await assert.rejects(readSharedMemory(worktree.worktreePath), /bytes/);
  assert.equal(await readFile(path.join(primary, 'MEMORY.md'), 'utf8'), before);
  assert.equal(await readFile(path.join(local, '.ha-memory-sync.json'), 'utf8'), state);
  assert.equal(await readFile(path.join(local, 'MEMORY.md'), 'utf8'), '# Native edit awaiting publication\n');
  await writeFile(path.join(local, 'env-gotchas.md'), await readFile(path.join(primary, 'env-gotchas.md'), 'utf8'));
  assert.equal(await readSharedMemory(worktree.worktreePath), '# Native edit awaiting publication\n');

  const synchronizedState = await readFile(path.join(local, '.ha-memory-sync.json'), 'utf8');
  await writeFile(path.join(local, 'MEMORY.md'), '# Another native index edit\n');
  await writeFile(path.join(local, 'env-gotchas.md'), '# Native environment edit\n');
  await writeSharedMemory(f.root, 'env-gotchas.md', '# Concurrent primary environment edit\n');
  await assert.rejects(ensureSharedMemory(worktree.worktreePath), /conflict/i);
  assert.equal(await readFile(path.join(primary, 'MEMORY.md'), 'utf8'), '# Native edit awaiting publication\n');
  assert.equal(await readFile(path.join(local, '.ha-memory-sync.json'), 'utf8'), synchronizedState);
  assert.equal(await readFile(path.join(local, 'env-gotchas.md'), 'utf8'), '# Native environment edit\n');
  assert.equal(await readFile(path.join(primary, 'env-gotchas.md'), 'utf8'), '# Concurrent primary environment edit\n');
});

test('valid compact recent alerts stay within the byte limit when shared memory is initialized', async t => {
  const f = await repository(t);
  await ensureSharedMemory(f.root);
  const alerts = Array.from({ length: 200 }, (_, index) => ({
    fingerprint: `alert-${index}`, level: 'warn', title: 'Title', body: 'x'.repeat(200), createdAt: Date.now(),
  }));
  const compact = `${JSON.stringify(alerts)}\n`;
  assert.ok(Buffer.byteLength(compact) < 64 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(alerts, null, 2)) > 64 * 1024, 'pretty-printing this valid ledger would overflow its transport limit');
  await writeSharedMemory(f.root, 'recent-alerts.md', compact);
  await ensureSharedMemory(f.root);
  const content = await readSharedMemory(f.root, 'recent-alerts.md');
  assert.ok(Buffer.byteLength(content) <= 64 * 1024);
  assert.deepEqual(JSON.parse(content), alerts, 'normalization must preserve every valid recent alert');
});
