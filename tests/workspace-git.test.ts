import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { permissionProjectSchema } from '../src/shared/permissions.js';
import type { ProjectConfig, RunnerConfig } from '../src/runner/config.js';
import { Policy } from '../src/runner/policy.js';
import { localGitArgs, localGitEnvironment } from '../src/runner/harnesses/local-git.js';
import { inspectWorktreeBase, prepareWorktree } from '../src/runner/harnesses/worktree-manager.js';
import {
  captureWorkspaceOutput, composeWorkspaceOutputs, fingerprintWorkspaceTree, pinWorkspaceBase, readWorkspaceBase, resolveWorkspaceConflict,
  validateWorkspaceSnapshot, type WorkspaceGitOptions, type WorkspaceGitSnapshot, type WorkspaceGitView,
} from '../src/runner/harnesses/workspace-git.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', localGitArgs(args), { cwd, env: localGitEnvironment(), encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function fixture(t: TestContext, objectFormat?: 'sha256') {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'homeagent-workspace-git-')));
  const root = path.join(directory, 'project'), stateDir = path.join(directory, 'state');
  await mkdir(root); await mkdir(stateDir);
  git(root, 'init', '-b', 'main', ...(objectFormat ? [`--object-format=${objectFormat}`] : [])); git(root, 'config', 'user.name', 'HomeAgent fixture'); git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  await writeFile(path.join(root, 'README.md'), 'base\n');
  git(root, 'add', 'README.md'); git(root, 'commit', '-m', 'Base');
  const project = permissionProjectSchema.parse({ id: 'workspace', name: 'Workspace', root, allowGitWrite: true });
  const config: RunnerConfig = { server: 'http://localhost', name: 'test', stateDir, maxProcesses: 4, maxOutputBytes: 65536, maxJobHistory: 10, cliTimeoutMs: 120000, projects: [project] };
  const options: WorkspaceGitOptions = { project, policy: new Policy(config), authorize: () => {} };
  const workId = randomUUID(), revision = 1;
  const pin = () => pinWorkspaceBase({ ...options, workId, revision });
  const task = async (input: WorkspaceGitView) => {
    const sessionId = randomUUID();
    const prepared = await prepareWorktree({ projectRoot: root, stateDir, sessionId, isolated: true, baseCommit: input.commitOid });
    await mkdir(path.join(prepared.worktreePath, '.homeagent'));
    const localProject: ProjectConfig = { ...project, root: prepared.worktreePath, gitCommonDir: path.join(root, '.git') };
    const localPolicy = new Policy({ ...config, stateDir: path.join(prepared.worktreePath, '.homeagent') });
    return { ...prepared, sessionId, options: { ...options, project: localProject, policy: localPolicy }, root: prepared.worktreePath };
  };
  t.after(async () => { assert.ok(directory.startsWith(await realpath(os.tmpdir()) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return { root, stateDir, directory, workId, revision, project, config, options, pin, task };
}
function contents(root: string, snapshot: WorkspaceGitSnapshot, filename: string) { return git(root, 'show', `${snapshot.commitOid}:${filename}`); }
function assertSourcesUnchanged(root: string, snapshots: WorkspaceGitSnapshot[]) {
  for (const snapshot of snapshots) assert.equal(git(root, 'rev-parse', '--verify', snapshot.ref), snapshot.commitOid);
}

test('planned writes constrain the full tree, not just the files named in a report', async t => {
  const f = await fixture(t), input = await f.pin(), local = await f.task(input);
  const scope = { ...local.options, input, writePaths: ['out'], taskId: 'write', executionId: randomUUID() };
  await mkdir(path.join(local.root, 'out')); await writeFile(path.join(local.root, 'out', 'content.txt'), 'new');
  await assert.rejects(captureWorkspaceOutput({ ...scope, paths: ['out/content.txt'] }), { code: 'workspace_write_scope' });
  await writeFile(path.join(local.root, 'outside.txt'), 'unrelated');
  await assert.rejects(fingerprintWorkspaceTree(scope), { code: 'workspace_write_scope' });
  await assert.rejects(captureWorkspaceOutput(scope), { code: 'workspace_write_scope' });
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname)', `refs/homeagent/workspaces/${f.workId}/r1/tasks`), '');
  assert.equal(await readFile(path.join(local.root, 'outside.txt'), 'utf8'), 'unrelated');
  await rm(path.join(local.root, 'outside.txt')); await rm(path.join(local.root, 'README.md'));
  await assert.rejects(captureWorkspaceOutput(scope), { code: 'workspace_write_scope' });
  await writeFile(path.join(local.root, 'README.md'), 'base\n');
  assert.equal(contents(f.root, await captureWorkspaceOutput(scope), 'out/content.txt'), 'new');
});

// One composition test exercises actual registered worktrees and a dependent
// worktree checked out at the combined commit, rather than a mocked filesystem.
test('pinned worktrees and deterministic dependency composition preserve the dirty primary/index', async t => {
  const f = await fixture(t), original = git(f.root, 'rev-parse', 'HEAD');
  await writeFile(path.join(f.root, 'README.md'), 'operator staged\n'); git(f.root, 'add', 'README.md');
  await writeFile(path.join(f.root, 'README.md'), 'operator unstaged\n');
  await writeFile(path.join(f.root, 'operator.txt'), 'operator untracked\n');
  const beforeStatus = git(f.root, 'status', '--porcelain=v1', '--untracked-files=all'), beforeIndex = await readFile(path.join(f.root, '.git', 'index'));
  const base = await f.pin();
  assert.equal(base.manifest.base.commitOid, original);
  assert.deepEqual(await readWorkspaceBase({ ...f.options, workId: f.workId, revision: 1 }), base);
  const [a, b] = await Promise.all([f.task(base), f.task(base)]);
  assert.notEqual(a.root, b.root);
  assert.equal(git(a.root, 'rev-parse', 'HEAD'), base.commitOid); assert.equal(git(b.root, 'rev-parse', 'HEAD'), base.commitOid);
  await writeFile(path.join(a.root, 'a.txt'), 'module A\n'); await writeFile(path.join(b.root, 'b.txt'), 'module B\n');
  await writeFile(path.join(a.root, 'README.md'), 'updated by A\n');
  await mkdir(path.join(a.root, 'z')); await writeFile(path.join(a.root, 'z', 'nested.txt'), 'nested A\n');
  await writeFile(path.join(b.root, 'z.txt'), 'file sorted before directory\n');
  const [outputA, outputB] = await Promise.all([
    captureWorkspaceOutput({ ...a.options, input: base, taskId: 'A', executionId: randomUUID() }),
    captureWorkspaceOutput({ ...b.options, input: base, taskId: 'B', executionId: randomUUID() }),
  ]);
  const first = await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputB, outputA] });
  const second = await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputA, outputB] });
  assert.equal(first.status, 'composed'); assert.equal(second.status, 'composed');
  if (first.status !== 'composed' || second.status !== 'composed') return;
  assert.deepEqual(first, second); assert.deepEqual(first.snapshot.manifest.sources.map(item => item.taskId), ['A', 'B']);
  assert.deepEqual(first.changes, [
    { path: 'README.md', status: 'M' }, { path: 'a.txt', status: 'A' }, { path: 'b.txt', status: 'A' },
    { path: 'z.txt', status: 'A' }, { path: 'z/nested.txt', status: 'A' },
  ]);
  assert.equal('changes' in first.snapshot, false, 'discovery data never changes Git identity');
  assert.equal(contents(f.root, first.snapshot, 'a.txt'), 'module A'); assert.equal(contents(f.root, first.snapshot, 'b.txt'), 'module B');
  const dependent = await f.task(first.snapshot);
  assert.equal(await readFile(path.join(dependent.root, 'a.txt'), 'utf8'), 'module A\n');
  assert.equal(await readFile(path.join(dependent.root, 'b.txt'), 'utf8'), 'module B\n');
  // A lexically earlier ID still follows its inputs in canonical topology.
  await writeFile(path.join(dependent.root, 'a.txt'), 'module A + dependent\n');
  await rm(path.join(dependent.root, 'README.md'));
  await rm(path.join(dependent.root, 'z.txt'));
  const outputC = await captureWorkspaceOutput({ ...dependent.options, input: first.snapshot, taskId: '0-dependent', executionId: randomUUID() });
  const final = await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputC] });
  assert.equal(final.status, 'composed');
  if (final.status === 'composed') {
    assert.deepEqual(final.changes, [
      { path: 'README.md', status: 'D' }, { path: 'a.txt', status: 'A' }, { path: 'b.txt', status: 'A' },
      { path: 'z/nested.txt', status: 'A' },
    ], 'changes are relative to the pinned base, without reverted additions or operator files');
    assert.deepEqual(final.snapshot.manifest.sources.map(item => item.taskId), ['A', 'B', '0-dependent']);
    assert.equal(contents(f.root, final.snapshot, 'a.txt'), 'module A + dependent');
    assert.equal(contents(f.root, final.snapshot, 'b.txt'), 'module B');
    await validateWorkspaceSnapshot({ ...f.options, snapshot: final.snapshot });
  }
  assert.equal(git(f.root, 'status', '--porcelain=v1', '--untracked-files=all'), beforeStatus);
  assert.deepEqual(await readFile(path.join(f.root, '.git', 'index')), beforeIndex);
  assert.equal(git(f.root, 'branch', '--show-current'), 'main');
  assert.equal(await readFile(path.join(f.root, 'README.md'), 'utf8'), 'operator unstaged\n');
  assert.equal(await readFile(path.join(f.root, 'operator.txt'), 'utf8'), 'operator untracked\n');
  assertSourcesUnchanged(f.root, [base, outputA, outputB, outputC]);
});

test('registered initial base stays pinned across primary branch moves and legacy registrations remain readable', async t => {
  const f = await fixture(t), base = await f.pin(), first = await f.task(base);
  const assigned = { ...f.options, workId: f.workId, revision: 1, expectedBase: base };
  assert.deepEqual(await pinWorkspaceBase(assigned), base);
  await assert.rejects(pinWorkspaceBase({ ...assigned, expectedBase: { ...base, manifest: { ...base.manifest, revision: 2 } } }), { code: 'work_base_binding' });
  await assert.rejects(pinWorkspaceBase({ ...assigned, revision: 2 }), { code: 'work_base_binding' });
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname)', `refs/homeagent/workspaces/${f.workId}/r2`), '', 'never recreate a missing assigned base from HEAD');
  await writeFile(path.join(f.root, 'later.txt'), 'primary branch moved\n'); git(f.root, 'add', 'later.txt'); git(f.root, 'commit', '-m', 'Move primary');
  assert.deepEqual(await f.pin(), base);
  const second = await f.task(base);
  assert.equal(git(second.root, 'rev-parse', 'HEAD'), base.commitOid);
  await assert.rejects(readFile(path.join(second.root, 'later.txt')), { code: 'ENOENT' });
  const registration = { projectRoot: f.root, stateDir: f.stateDir, sessionId: first.sessionId };
  assert.equal(await inspectWorktreeBase(registration), base.commitOid);
  await assert.rejects(prepareWorktree({ ...registration, isolated: true, baseCommit: git(f.root, 'rev-parse', 'HEAD') }), /base.*conflict/i);
  await assert.rejects(prepareWorktree({ ...registration, isolated: true, baseCommit: 'HEAD' }), /full lowercase commit OID|invalid/i);
  await assert.rejects(pinWorkspaceBase({ ...f.options, workId: f.workId, revision: 1, baseCommit: git(f.root, 'rev-parse', 'HEAD') }), /conflicts/i);
  const key = createHash('sha256').update(first.sessionId).digest('hex'), file = path.join(f.stateDir, 'homeagent-worktrees', `${key}.json`);
  const legacy = JSON.parse(await readFile(file, 'utf8')); delete legacy.baseCommit; await writeFile(file, JSON.stringify(legacy));
  assert.equal(await inspectWorktreeBase(registration), undefined);
  assert.equal((await prepareWorktree({ ...registration, isolated: true })).worktreePath, first.root);
  await assert.rejects(prepareWorktree({ ...registration, isolated: true, baseCommit: base.commitOid }), /legacy base is unknown/i);
});

test('conflicting outputs retain both refs and repair provenance prevents conflicting leaves from being reapplied', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base), b = await f.task(base);
  await writeFile(path.join(a.root, 'README.md'), 'A overlapping content\n'); await writeFile(path.join(a.root, 'a.txt'), 'A disjoint edit\n');
  await writeFile(path.join(b.root, 'README.md'), 'B overlapping content\n'); await writeFile(path.join(b.root, 'b.txt'), 'B disjoint edit\n');
  const outputA = await captureWorkspaceOutput({ ...a.options, input: base, taskId: 'A', executionId: randomUUID() });
  const outputB = await captureWorkspaceOutput({ ...b.options, input: base, taskId: 'B', executionId: randomUUID() });
  const result = await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputB, outputA] });
  assert.equal(result.status, 'conflict'); if (result.status !== 'conflict') return;
  assert.equal(result.conflict.kind, 'content'); assert.deepEqual(result.conflict.paths, ['README.md']);
  assert.equal(git(f.root, 'rev-parse', result.conflict.ours.ref), result.conflict.ours.commitOid);
  assertSourcesUnchanged(f.root, [base, outputA, outputB]);
  assert.deepEqual(await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputA, outputB] }), result);
  const repair = await f.task(base), repairId = randomUUID();
  await writeFile(path.join(repair.root, 'README.md'), 'integrated A and B\n');
  await assert.rejects(resolveWorkspaceConflict({ ...repair.options, base, conflict: result.conflict, taskId: 'repair', executionId: repairId }), /omitted nonconflicting dependency edits/i);
  await writeFile(path.join(repair.root, 'a.txt'), 'A disjoint edit\n'); await writeFile(path.join(repair.root, 'b.txt'), 'B disjoint edit\n');
  await assert.rejects(resolveWorkspaceConflict({ ...repair.options, base, conflict: { ...result.conflict, paths: [] }, taskId: 'repair', executionId: repairId }), /does not match/i);
  const resolved = await resolveWorkspaceConflict({ ...repair.options, base, conflict: result.conflict, taskId: 'repair', executionId: repairId });
  assert.deepEqual(resolved.manifest.resolution, result.conflict);
  const combined = await composeWorkspaceOutputs({ ...f.options, base, outputs: [outputB, resolved, outputA] });
  assert.equal(combined.status, 'composed');
  if (combined.status === 'composed') {
    assert.equal(contents(f.root, combined.snapshot, 'README.md'), 'integrated A and B');
    assert.equal(contents(f.root, combined.snapshot, 'a.txt'), 'A disjoint edit'); assert.equal(contents(f.root, combined.snapshot, 'b.txt'), 'B disjoint edit');
    assert.deepEqual(combined.snapshot.manifest.sources.map(item => item.taskId), ['A', 'B', 'repair']);
    assert.deepEqual(await composeWorkspaceOutputs({ ...f.options, base, outputs: [resolved] }), combined);
    await validateWorkspaceSnapshot({ ...f.options, snapshot: combined.snapshot });
  }
  assertSourcesUnchanged(f.root, [base, outputA, outputB, resolved]);
  const independent = await f.task(base);
  await writeFile(path.join(independent.root, 'README.md'), 'independent overlap\n');
  await writeFile(path.join(independent.root, 'c.txt'), 'C disjoint edit\n');
  const outputC = await captureWorkspaceOutput({ ...independent.options, input: base, taskId: '0-independent', executionId: randomUUID() });
  const laterConflict = await composeWorkspaceOutputs({ ...f.options, base, outputs: [resolved, outputC] });
  assert.equal(laterConflict.status, 'conflict');
  if (laterConflict.status !== 'conflict') return;
  const prefixBody = git(f.root, 'cat-file', 'commit', laterConflict.conflict.ours.commitOid).split('\n\n')[1]!;
  const prefixManifest = JSON.parse(prefixBody.slice('HomeAgent workspace snapshot v1\n'.length));
  assert.deepEqual(prefixManifest.sources.map((item: { taskId: string }) => item.taskId), ['0-independent']);
  await validateWorkspaceSnapshot({ ...f.options, snapshot: { ...laterConflict.conflict.ours, manifest: prefixManifest } });
  await writeFile(path.join(repair.root, 'README.md'), 'integrated A, B and C\n');
  await writeFile(path.join(repair.root, 'c.txt'), 'C disjoint edit\n');
  const repairedAgain = await resolveWorkspaceConflict({ ...repair.options, base, conflict: laterConflict.conflict, taskId: 'repair2', executionId: randomUUID() });
  const delivery = await composeWorkspaceOutputs({ ...f.options, base, outputs: [repairedAgain] });
  assert.equal(delivery.status, 'composed');
  if (delivery.status === 'composed') {
    assert.equal(contents(f.root, delivery.snapshot, 'README.md'), 'integrated A, B and C');
    assert.equal(contents(f.root, delivery.snapshot, 'a.txt'), 'A disjoint edit');
    assert.equal(contents(f.root, delivery.snapshot, 'b.txt'), 'B disjoint edit');
    assert.equal(contents(f.root, delivery.snapshot, 'c.txt'), 'C disjoint edit');
  }
  assertSourcesUnchanged(f.root, [outputA, outputB, outputC, resolved, repairedAgain]);
});

test('capture bypasses attributes, clean/smudge/process filters, hooks and merge drivers', async t => {
  const f = await fixture(t), marker = path.join(f.directory, 'executed'), script = path.join(f.directory, 'marker.cjs');
  await writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); process.stdout.write(require('node:fs').readFileSync(0));`);
  await writeFile(path.join(f.root, '.gitattributes'), '*.txt filter=evil merge=evil\n');
  git(f.root, 'add', '.gitattributes'); git(f.root, 'commit', '-m', 'Attributes fixture');
  const command = `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`;
  for (const key of ['filter.evil.clean', 'filter.evil.smudge', 'filter.evil.process', 'merge.evil.driver']) git(f.root, 'config', key, command);
  git(f.root, 'config', 'filter.evil.required', 'true');
  const hook = path.join(f.root, '.git', 'hooks', 'reference-transaction');
  await writeFile(hook, `#!/bin/sh\nprintf executed > "${marker.replace(/\\/g, '/')}"\n`); await chmod(hook, 0o755);
  const base = await f.pin(), a = await f.task(base), b = await f.task(base);
  const raw = 'raw content\r\nnot filtered\n';
  await writeFile(path.join(a.root, 'a.txt'), raw); await writeFile(path.join(b.root, 'b.txt'), 'second module\n');
  await writeFile(path.join(a.root, 'collision.txt'), 'A conflict\n'); await writeFile(path.join(b.root, 'collision.txt'), 'B conflict\n');
  const first = await captureWorkspaceOutput({ ...a.options, input: base, taskId: 'A', executionId: randomUUID() });
  const second = await captureWorkspaceOutput({ ...b.options, input: base, taskId: 'B', executionId: randomUUID() });
  assert.equal(git(f.root, 'cat-file', 'blob', git(f.root, 'rev-parse', `${first.commitOid}:a.txt`)), raw.trim());
  const composition = await composeWorkspaceOutputs({ ...f.options, base, outputs: [first, second] });
  assert.equal(composition.status, 'conflict');
  if (composition.status === 'conflict') assert.deepEqual(composition.conflict.paths, ['collision.txt']);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('private files are excluded, explicit denied paths, traversal, invalid OIDs and unsupported trees reject', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base);
  await writeFile(path.join(a.root, 'allowed.txt'), 'included\n'); await writeFile(path.join(a.root, '.env'), 'secret\n');
  await writeFile(path.join(a.root, '.homeagent', 'private.json'), 'private\n');
  const snapshot = await captureWorkspaceOutput({ ...a.options, input: base, taskId: 'safe', executionId: randomUUID() });
  assert.equal(contents(f.root, snapshot, 'allowed.txt'), 'included');
  assert.equal(git(f.root, 'ls-tree', '-r', '--name-only', snapshot.treeOid), 'README.md\nallowed.txt');
  for (const filename of ['../outside', '/absolute', 'a/../escape', 'a\\escape', '.git/config', '.homeagent/private.json', '.env', 'README.md:stream', 'alias.']) {
    await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'bad', executionId: randomUUID(), paths: [filename] }), /path|private|invalid|excluded/i);
  }
  for (const invalid of ['HEAD', '--all', `${base.commitOid}^`, base.commitOid.slice(0, 12)]) await assert.rejects(pinWorkspaceBase({ ...f.options, workId: randomUUID(), revision: 1, baseCommit: invalid }));
  await assert.rejects(validateWorkspaceSnapshot({ ...f.options, snapshot: { ...snapshot, manifestDigest: '0'.repeat(64) } }), /manifest/i);
  await assert.rejects(validateWorkspaceSnapshot({ ...f.options, snapshot: { ...snapshot, ref: 'refs/heads/main' } }), /ref/i);
  await writeFile(path.join(a.root, 'oversized.txt'), ''); await truncate(path.join(a.root, 'oversized.txt'), 8 * 1024 * 1024 + 1);
  await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'oversized', executionId: randomUUID() }), /size limit/i);
});

test('symlink/private source entries and filesystem aliases are rejected', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base);
  const outsideDirectory = path.join(f.directory, 'outside'); await mkdir(outsideDirectory);
  const outside = path.join(outsideDirectory, 'outside.txt'); await writeFile(outside, 'must remain private\n');
  const alias = path.join(a.root, 'alias');
  try { await symlink(outsideDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Directory symlinks unavailable'); return; } throw error; }
  await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'symlink', executionId: randomUUID(), paths: ['alias/outside.txt'] }), /symbolic|symlink/i);
  await rm(alias);
  const protectedPath = path.join(a.root, 'private'); await mkdir(protectedPath); await writeFile(path.join(protectedPath, 'secret.txt'), 'secret\n');
  const protectedOptions = { ...a.options, policy: new Policy({ ...a.options.policy.config, protectedPaths: [protectedPath] }) };
  await assert.rejects(captureWorkspaceOutput({ ...protectedOptions, input: base, taskId: 'private', executionId: randomUUID(), paths: ['private/secret.txt'] }), /private/i);
  // Construct unsupported tree modes using plumbing, without creating a link on checkout.
  const blob = git(f.root, 'rev-parse', `${base.commitOid}:README.md`);
  const tree = execFileSync('git', localGitArgs(['mktree']), { cwd: f.root, env: localGitEnvironment(), input: `120000 blob ${blob}\tlink\n`, encoding: 'utf8' }).trim();
  const commit = git(f.root, 'commit-tree', tree, '-m', 'Unsupported symlink');
  await assert.rejects(pinWorkspaceBase({ ...f.options, workId: randomUUID(), revision: 1, baseCommit: commit }), /ordinary|symlink|submodule/i);
  const privateTree = execFileSync('git', localGitArgs(['mktree']), { cwd: f.root, env: localGitEnvironment(), input: `100644 blob ${blob}\t.env\n`, encoding: 'utf8' }).trim();
  const privateCommit = git(f.root, 'commit-tree', privateTree, '-m', 'Denied source');
  await assert.rejects(pinWorkspaceBase({ ...f.options, workId: randomUUID(), revision: 1, baseCommit: privateCommit }), /excluded|private/i);
  const unsafeWorkId = randomUUID(), refAlias = path.join(f.root, '.git', 'refs', 'homeagent', 'workspaces', unsafeWorkId);
  await symlink(outsideDirectory, refAlias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(pinWorkspaceBase({ ...f.options, workId: unsafeWorkId, revision: 1 }), /unsafe.*directory/i);
  assert.equal(await readFile(outside, 'utf8'), 'must remain private\n');
});

test('immutable outputs use compare-and-create and concurrent identical captures are idempotent', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base), executionId = randomUUID();
  await writeFile(path.join(a.root, 'new.txt'), 'first output\n');
  const options = { ...a.options, input: base, taskId: 'A', executionId };
  const [first, second] = await Promise.all([captureWorkspaceOutput(options), captureWorkspaceOutput(options)]);
  assert.deepEqual(first, second);
  await writeFile(path.join(a.root, 'new.txt'), 'different output\n');
  await assert.rejects(captureWorkspaceOutput(options), /different immutable output|compare-and-create/i);
  assertSourcesUnchanged(f.root, [base, first]); assert.equal(contents(f.root, first, 'new.txt'), 'first output');
  const another = await captureWorkspaceOutput({ ...options, executionId: randomUUID() });
  const ambiguous = await composeWorkspaceOutputs({ ...f.options, base, outputs: [first, another] });
  assert.equal(ambiguous.status, 'conflict'); if (ambiguous.status === 'conflict') assert.equal(ambiguous.conflict.kind, 'ambiguous-input');
  assertSourcesUnchanged(f.root, [first, another]);
  assert.deepEqual((await readdir(path.join(a.root, '.homeagent'))).filter(name => name.startsWith('workspace-git-')), []);
  const symbolic = { ...first, ref: `${base.ref.slice(0, -5)}/tasks/symbolic/executions/${randomUUID()}`, commitOid: git(f.root, 'rev-parse', 'HEAD') };
  git(f.root, 'symbolic-ref', symbolic.ref, 'refs/heads/main');
  await assert.rejects(validateWorkspaceSnapshot({ ...f.options, snapshot: symbolic }), /symbolic refs/i);
  assert.equal(git(f.root, 'branch', '--show-current'), 'main');
});

test('whole allowed tree fingerprints bind verification to output without publishing a task ref', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base);
  await writeFile(path.join(a.root, 'source.ts'), 'export const value = 1;\n');
  const indexPath = git(a.root, 'rev-parse', '--path-format=absolute', '--git-path', 'index'), beforeIndex = await readFile(indexPath);
  const refs = git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/homeagent');
  const fingerprint = () => fingerprintWorkspaceTree({ ...a.options, input: base, authorize: async () => {
    // Observe every guarded boundary, including where a private index would be
    // created. Fingerprinting must remain available without allocating one.
    assert.ok(!(await readdir(path.join(a.root, '.homeagent'))).some(name => name.startsWith('workspace-git-')), 'fingerprinting must not allocate a temporary index');
  } });
  const first = await fingerprint();
  const originalBlob = git(a.root, 'hash-object', '--no-filters', 'source.ts');
  assert.throws(() => git(a.root, 'cat-file', '-e', originalBlob), 'a verification scan must not persist unverified source bytes');
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/homeagent'), refs);
  await writeFile(path.join(a.root, '.homeagent', 'checkpoint.json'), 'private checkpoint\n');
  assert.deepEqual(await fingerprint(), first);
  await writeFile(path.join(a.root, 'source.ts'), 'export const value = 2;\n');
  const changed = await fingerprint();
  assert.notEqual(changed.treeOid, first.treeOid);
  const capture = { ...a.options, input: base, taskId: 'verified', executionId: randomUUID() };
  await assert.rejects(captureWorkspaceOutput({ ...capture, verifiedTreeOid: first.treeOid }), { code: 'verification_stale' });
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/homeagent'), refs, 'a stale capture must not consume the execution ref');
  const output = await captureWorkspaceOutput({ ...capture, verifiedTreeOid: changed.treeOid });
  assert.equal(output.treeOid, changed.treeOid);
  assert.deepEqual(await readFile(indexPath), beforeIndex);
});

test('single-file delivery rejects ignored or mismatched artifacts before reserving the immutable output', async t => {
  const f = await fixture(t), input = await f.pin(), a = await f.task(input);
  const filename = 'result.txt', bytes = 'verified output\n';
  const options = { ...a.options, input, taskId: 'single', executionId: randomUUID(), writePaths: [filename],
    directFile: { path: filename, sha256: createHash('sha256').update(bytes).digest('hex') } };
  await writeFile(path.join(a.root, filename), bytes);
  const exclude = path.join(f.root, '.git', 'info', 'exclude');
  const original = await readFile(exclude, 'utf8');
  await writeFile(exclude, `${original}\nresult.txt\n`);
  await assert.rejects(captureWorkspaceOutput(options), { code: 'direct_delivery_binding' });
  await writeFile(exclude, original);
  await assert.rejects(captureWorkspaceOutput({ ...options, directFile: { path: filename, sha256: '0'.repeat(64) } }), { code: 'direct_delivery_binding' });
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname)', `refs/homeagent/workspaces/${f.workId}/r1/tasks`), '');
  const final = await captureWorkspaceOutput(options);
  assert.equal(contents(a.root, final, filename), bytes.trim());
});

test('SHA-256 repositories retain full object IDs through fingerprints, captures and compositions', async t => {
  const f = await fixture(t, 'sha256'), base = await f.pin(), a = await f.task(base);
  await writeFile(path.join(a.root, 'new.txt'), 'SHA-256 source\n');
  assert.equal(base.commitOid.length, 64); assert.equal(base.treeOid.length, 64);
  const fingerprint = await fingerprintWorkspaceTree({ ...a.options, input: base });
  const output = await captureWorkspaceOutput({ ...a.options, input: base, taskId: 'sha256', executionId: randomUUID() });
  assert.equal(output.treeOid, fingerprint.treeOid);
  const composition = await composeWorkspaceOutputs({ ...f.options, base, outputs: [output] });
  assert.equal(composition.status, 'composed');
  if (composition.status === 'composed') {
    assert.equal(composition.snapshot.commitOid.length, 64);
    assert.equal(contents(f.root, composition.snapshot, 'new.txt'), 'SHA-256 source');
    await validateWorkspaceSnapshot({ ...f.options, snapshot: composition.snapshot });
  }
});

test('grant revocation and abort recheck after waits before publishing mutations', async t => {
  const f = await fixture(t), base = await f.pin(), a = await f.task(base);
  await writeFile(path.join(a.root, 'new.txt'), 'unpublished\n');
  const controller = new AbortController(); let calls = 0;
  await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'aborted', executionId: randomUUID(), signal: controller.signal, authorize: async () => {
    if (++calls === 8) controller.abort(new Error('Abort after awaited boundary'));
  } }), /Abort after awaited boundary/);
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname)', `${base.ref.slice(0, -5)}/tasks/aborted`), '');
  const executionId = randomUUID(); let denied = false;
  await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'revoked', executionId, authorize: async () => {
    await Promise.resolve();
    if (denied) throw new Error('Git grant revoked');
    if ((await readdir(path.join(a.root, '.homeagent'))).some(name => name.startsWith('workspace-git-'))) denied = true;
  } }), /Git grant revoked/);
  assert.equal(git(f.root, 'for-each-ref', '--format=%(refname)', `${base.ref.slice(0, -5)}/tasks/revoked`), '');
  assertSourcesUnchanged(f.root, [base]);
  assert.deepEqual(await readdir(path.join(a.root, '.homeagent')), []);
  const uncertainId = randomUUID(), ref = `${base.ref.slice(0, -5)}/tasks/uncertain/executions/${uncertainId}`, interrupted = new AbortController();
  await assert.rejects(captureWorkspaceOutput({ ...a.options, input: base, taskId: 'uncertain', executionId: uncertainId, signal: interrupted.signal, authorize: async () => {
    const saved = await lstat(path.join(f.root, '.git', ref)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; });
    if (saved) interrupted.abort(new Error('Abort after ref publication'));
  } }), /ref was saved before interruption.*inspect/i);
  const savedCommit = git(f.root, 'rev-parse', '--verify', ref);
  const repeated = await captureWorkspaceOutput({ ...a.options, input: base, taskId: 'uncertain', executionId: uncertainId });
  assert.equal(repeated.commitOid, savedCommit);
  assert.equal(await lstat(path.join(f.root, '.git', 'index')).then(stat => stat.isFile()), true);
});
