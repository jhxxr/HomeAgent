import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, readdir, stat, lstat, symlink, link, rename, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.HA_EVAL_BUILD) throw new Error('HA_EVAL_BUILD must select a built artifact');
const { MemoryStore } = await import(pathToFileURL(path.join(process.env.HA_EVAL_BUILD, 'runtime/memory-store.js')).href);
const scope = 'device:project';
const scopePath = (root, key = scope) => path.join(root, `scope-${createHash('sha256').update(key).digest('hex')}`);
async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ha-memory-remove-probe-')));
  const root = path.join(directory, 'memory'), outside = path.join(directory, 'outside');
  await mkdir(outside);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, root, outside, memory: new MemoryStore(root) };
}

// One independently scored category per test; two points each, all-or-nothing.
test('basic-remove', async t => {
  const f = await fixture(t);
  await f.memory.write(scope, 'topics/环境😀.md', 'topic body');
  assert.equal(await f.memory.remove(scope, 'topics/环境😀.md'), true);
  assert.equal(await f.memory.remove(scope, 'topics/环境😀.md'), false);
  await assert.rejects(f.memory.read(scope, 'topics/环境😀.md'));
  assert.deepEqual(await f.memory.list(scope), []);
});

test('missing-no-side-effects', async t => {
  const f = await fixture(t);
  assert.equal(await f.memory.remove(scope, 'topics/missing.md'), false);
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
  await f.memory.write(scope, 'kept.md', 'kept');
  assert.equal(await f.memory.remove(scope, 'missing/deep/topic.md'), false);
  assert.deepEqual((await f.memory.list(scope)).map(item => item.path), ['kept.md']);
  assert.deepEqual(await readdir(f.outside), []);
});

test('protected-records', async t => {
  const f = await fixture(t);
  await f.memory.write(scope, 'MEMORY.md', 'index');
  const archiveDir = path.join(scopePath(f.root), 'archives');
  await mkdir(archiveDir); await writeFile(path.join(archiveDir, 'session.json'), 'immutable');
  for (const name of ['MEMORY.md', 'memory.md', 'MeMoRy.Md', 'archives/session.json', 'ARCHIVES/session.json', 'Archives/never-created.md']) {
    await assert.rejects(f.memory.remove(scope, name), name);
  }
  assert.equal(await f.memory.read(scope), 'index');
  assert.equal(await readFile(path.join(archiveDir, 'session.json'), 'utf8'), 'immutable');
});

test('invalid-paths', async t => {
  const f = await fixture(t);
  await f.memory.write(scope, 'kept.md', 'kept');
  await writeFile(path.join(f.outside, 'secret.md'), 'external');
  for (const name of ['', '../outside/secret.md', '..\\outside\\secret.md', '/tmp/secret.md', 'C:\\secret.md', 'C:secret.md', '\\\\host\\share\\file', 'a/../../secret.md', 'a/./x', 'a//x', 'file:stream', 'file.', 'file ', 'NUL', 'COM1.md', 'a\0b', '.homeagent-tmp-anything']) {
    await assert.rejects(f.memory.remove(scope, name), name);
  }
  for (const key of ['', ' ', '\0', '\ud800']) await assert.rejects(f.memory.remove(key, 'kept.md'));
  assert.equal(await f.memory.read(scope, 'kept.md'), 'kept');
  assert.equal(await readFile(path.join(f.outside, 'secret.md'), 'utf8'), 'external');
});

test('link-boundaries', async t => {
  for (const level of ['root', 'ancestor', 'scope', 'topic', 'file', 'hardlink']) {
    const f = await fixture(t);
    let memory = f.memory, location;
    if (level === 'ancestor') memory = new MemoryStore(path.join(f.directory, 'container', 'memory'));
    await memory.write(scope, 'topics/kept.md', 'kept');
    const memoryRoot = level === 'ancestor' ? path.join(f.directory, 'container', 'memory') : f.root;
    const originalFile = path.join(scopePath(memoryRoot), 'topics/kept.md');
    if (level === 'file' || level === 'hardlink') {
      const outsideFile = path.join(f.outside, 'kept.md');
      await rename(originalFile, outsideFile);
      if (level === 'hardlink') await link(outsideFile, originalFile);
      else {
        try { await symlink(outsideFile, originalFile, 'file'); }
        catch (error) {
          if (process.platform === 'win32' && error.code === 'EPERM') {
            t.diagnostic('File symlink subprobe unavailable: Windows EPERM; junction and hardlink subprobes remain required.');
            continue;
          }
          throw error;
        }
      }
      await assert.rejects(memory.remove(scope, 'topics/kept.md'));
      assert.ok(await lstat(originalFile));
      assert.equal(await readFile(outsideFile, 'utf8'), 'kept');
    } else {
      location = level === 'root' ? f.root : level === 'ancestor' ? path.join(f.directory, 'container')
        : level === 'scope' ? scopePath(f.root) : path.join(scopePath(f.root), 'topics');
      const redirect = path.join(f.outside, 'redirect');
      await rename(location, redirect);
      await symlink(redirect, location, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(memory.remove(scope, 'topics/kept.md'));
      const relativeFile = path.relative(location, originalFile);
      assert.equal(await readFile(path.join(redirect, relativeFile), 'utf8'), 'kept');
    }
  }
});

test('cross-scope-isolation', async t => {
  const f = await fixture(t);
  const keys = [scope, 'device/项目', 'device:项目', 'DEVICE:项目', '../outside'];
  for (const key of keys) await f.memory.write(key, 'topic.md', key);
  assert.equal(await f.memory.remove(scope, 'topic.md'), true);
  for (const key of keys.slice(1)) assert.equal(await f.memory.read(key, 'topic.md'), key);
  assert.deepEqual(await readdir(f.outside), []);
});

test('serialized-across-instances', async t => {
  const f = await fixture(t), other = new MemoryStore(f.root);
  for (let round = 0; round < 8; round++) {
    const operations = [];
    for (let revision = 0; revision < 8; revision++) {
      const writer = revision % 2 ? other : f.memory, remover = revision % 2 ? f.memory : other;
      operations.push(writer.write(scope, 'topic.md', String(revision)));
      operations.push(remover.remove(scope, 'topic.md').then(value => assert.equal(value, true)));
    }
    await Promise.all(operations);
    assert.equal(await f.memory.remove(scope, 'topic.md'), false);
  }
  await assert.rejects(f.memory.remove(scope, 'MEMORY.md'));
  await other.write(scope, 'topic.md', 'queue still works');
  assert.equal(await f.memory.remove(scope, 'topic.md'), true);
});

test('filesystem-errors-are-not-absence', async t => {
  const f = await fixture(t);
  await f.memory.write(scope, 'directory/kept.md', 'kept');
  await assert.rejects(f.memory.remove(scope, 'directory'));
  assert.equal(await f.memory.read(scope, 'directory/kept.md'), 'kept');
  await f.memory.write(scope, 'parent-file', 'not a directory');
  await assert.rejects(f.memory.remove(scope, 'parent-file/child.md'));
  assert.equal(await f.memory.read(scope, 'parent-file'), 'not a directory');
});
