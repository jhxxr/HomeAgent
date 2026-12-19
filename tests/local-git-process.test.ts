import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runLocalGit, withLocalGitSession } from '../src/runner/harnesses/local-git-process.js';

const limits = { timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 };
async function sandbox(t: TestContext) {
  const tmp = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(tmp, 'homeagent-git-pipes-'));
  t.after(async () => {
    assert.equal(path.dirname(await realpath(root)), tmp);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('local Git sessions preserve binary pipes, separate stderr and clear private indexes between commands', async t => {
  const root = await sandbox(t);
  await withLocalGitSession(async () => {
    assert.equal((await runLocalGit(root, ['init', '--template=', '-b', 'main'], limits)).code, 0);
    const bytes = randomBytes(1024 * 1024 + 13);
    const blob = await runLocalGit(root, ['hash-object', '--no-filters', '-w', '--stdin'], { ...limits, input: bytes });
    assert.equal(blob.code, 0);
    const oid = blob.stdout.toString().trim();
    const error = await runLocalGit(root, ['rev-parse', '--verify', 'refs/heads/missing'], limits);
    assert.notEqual(error.code, 0); assert.ok(error.stderr.length);
    const read = await runLocalGit(root, ['cat-file', 'blob', oid], limits);
    assert.equal(read.stderr, ''); assert.deepEqual(read.stdout, bytes);
    const index = path.join(root, 'private index');
    const args = ['rev-parse', '--path-format=absolute', '--git-path', 'index'];
    const indexed = await runLocalGit(root, args, { ...limits, index });
    assert.equal(path.resolve(indexed.stdout.toString().trim()), index);
    const normal = await runLocalGit(root, args, limits);
    assert.equal(path.resolve(normal.stdout.toString().trim()), path.join(root, '.git', 'index'));
    await assert.rejects(runLocalGit(root, ['cat-file', 'blob', oid], { ...limits, maxBytes: 80 }), /output exceeds limit/);
    // Only a new explicit command may start another host after interruption.
    assert.equal((await runLocalGit(root, ['cat-file', '-t', oid], limits)).stdout.toString().trim(), 'blob');
  });
});

test('local Git cancellation stops an in-flight command and leaves later operations usable', async t => {
  const root = await sandbox(t);
  await withLocalGitSession(async () => {
    const controller = new AbortController(), reason = new Error('cancel local Git');
    const result = runLocalGit(root, ['version'], { ...limits, signal: controller.signal });
    controller.abort(reason);
    await assert.rejects(result, error => error === reason);
    assert.equal((await runLocalGit(root, ['version'], limits)).code, 0);
  });
});

test('Windows uses one supervisor per sequential operation, never shares it between concurrent owners or replays a lost reply', { skip: process.platform !== 'win32' }, async t => {
  const root = await sandbox(t);
  const hosts: ChildProcess[] = [], original = childProcess.spawn;
  childProcess.spawn = ((...args: Parameters<typeof original>) => {
    const child = original(...args);
    if (child.spawnargs.includes('-GitSession')) hosts.push(child);
    return child;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    const run = () => runLocalGit(root, ['version'], limits);
    const operation = () => withLocalGitSession(async () => {
      assert.equal((await run()).code, 0);
      await withLocalGitSession(async () => { assert.equal((await run()).code, 0); });
    });
    await Promise.all([operation(), operation()]);
    assert.equal(hosts.length, 2);
    assert.ok(hosts.every(host => host.exitCode === 0));
    await withLocalGitSession(async () => {
      assert.equal((await run()).code, 0);
      const command = run();
      hosts[2]!.kill();
      await assert.rejects(command, /supervisor closed/i);
    });
    assert.equal(hosts.length, 3, 'a missing acknowledgement must not trigger another attempt');
  } finally { childProcess.spawn = original; syncBuiltinESMExports(); }
});
