import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, symlink, link, rename, stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { MemoryStore } from '../src/runtime/memory-store.js';
import type { RuntimeMessage, RuntimeSession } from '../src/runtime/types.js';

const scope = 'project:alpha/device:runner';
const scopePath = (root: string, key = scope) => path.join(root, `scope-${createHash('sha256').update(key).digest('hex')}`);
async function fixture() {
  // Windows CI TEMP can be an 8.3 alias, so keep the fixture on its canonical path.
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'homeagent-v2-memory-')));
  const root = path.join(directory, 'memory');
  const outside = path.join(directory, 'outside');
  await mkdir(outside);
  return { directory, root, outside, memory: new MemoryStore(root), cleanup: async () => {
    assert.ok(path.resolve(directory).startsWith(await realpath(os.tmpdir()) + path.sep));
    await rm(directory, { recursive: true, force: true });
  } };
}
function session(messages?: RuntimeMessage[]): RuntimeSession {
  return { id: '../../untrusted-session-id', scopeKey: scope, status: 'idle', tokenEst: 100000, followupDepth: 2,
    updatedAt: 123456, messages: messages ?? Array.from({ length: 15 }, (_, index) => [
      { role: 'user' as const, content: `Request ${index}: diagnose and fix a useful issue.` },
      { role: 'assistant' as const, content: `Inspecting ${index}`, toolCalls: [
        { id: `read_${index}_a`, name: 'read_file', args: { path: `${index}-a.ts` } },
        { id: `read_${index}_b`, name: 'read_file', args: { path: `${index}-b.ts` } },
      ] },
      { role: 'tool' as const, toolCallId: `read_${index}_a`, content: `Diagnostic outcome ${index} a` },
      { role: 'tool' as const, toolCallId: `read_${index}_b`, content: `Diagnostic outcome ${index} b` },
      { role: 'assistant' as const, content: `Resolved ${index}; validation passed.` },
    ]).flat() };
}
function assertCompleteBatches(messages: RuntimeMessage[]) {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool') assert.ok(pending.delete(message.toolCallId!), `orphan ${message.toolCallId}`);
    else {
      assert.equal(pending.size, 0, 'a pending tool batch was interrupted');
      for (const call of message.toolCalls ?? []) pending.add(call.id);
    }
  }
  assert.equal(pending.size, 0);
}

test('missing read/list/prefix are read-only, index is blank, and missing topic names are useful', async t => {
  const f = await fixture(); t.after(f.cleanup);
  assert.equal(await f.memory.read(scope), '');
  assert.deepEqual(await f.memory.list(scope), []);
  assert.match(await f.memory.prefix(scope), /No memory index yet/);
  await assert.rejects(f.memory.read(scope, 'topics/environment.md'), /Memory file not found: topics\/environment.md/);
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
});

test('scope encoding separates separators, punctuation, Unicode, case, and traversal-looking keys', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const keys = ['a/b', 'a:b', 'a_b', 'a\\b', 'a-b', 'A-B', '项目:甲', '项目:乙', '../outside'];
  for (const key of keys) await f.memory.write(key, 'MEMORY.md', `Memory for ${key}`);
  assert.equal((await readdir(f.root)).length, keys.length);
  for (const key of keys) assert.equal(await f.memory.read(key), `Memory for ${key}`);
  assert.deepEqual(await readdir(f.outside), []);
  for (const key of ['', ' ', '\0', '\ud800']) await assert.rejects(f.memory.read(key), /Invalid memory scope/);
});

test('all operations reject absolute paths, traversal, drive-relative paths, ADS, reserved names, and ambiguous components', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.memory.write(scope, 'MEMORY.md', 'Original');
  for (const filename of [
    '../outside', '..\\outside', '/tmp/secret', 'C:\\secret', 'C:secret', '\\\\host\\share\\secret',
    'topics/../../secret', 'topics/./note.md', 'topics//note.md', 'note.md:stream', 'note.md.', 'note.md ',
    'NUL', 'AUX.md', 'topics/COM1.txt', 'topics\0.md', '', './MEMORY.md', '.homeagent-tmp-secret',
  ]) {
    await assert.rejects(f.memory.read(scope, filename), /Invalid memory path/, filename);
    await assert.rejects(f.memory.write(scope, filename, 'changed'), /Invalid memory path/, filename);
  }
  assert.equal(await f.memory.read(scope), 'Original');
  assert.deepEqual(await readdir(f.outside), []);
});

test('index has hard UTF-8 and 200-line bounds; failed writes preserve the previous file', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const exact = '中'.repeat(8533) + 'a'; // 25,600 UTF-8 bytes.
  assert.equal(Buffer.byteLength(exact), 25 * 1024);
  await f.memory.write(scope, 'MEMORY.md', exact);
  assert.equal(await f.memory.read(scope), exact);
  await assert.rejects(f.memory.write(scope, 'memory.md', exact + '中'), /UTF-8 bytes/);
  assert.equal(await f.memory.read(scope), exact);
  const lines = Array.from({ length: 200 }, (_, index) => `Line ${index}`).join('\n') + '\n';
  await f.memory.write(scope, 'MEMORY.md', lines);
  assert.equal(await f.memory.read(scope), lines);
  for (const separator of ['\n', '\r\n', '\r']) {
    await assert.rejects(f.memory.write(scope, 'MEMORY.md', Array(201).fill('x').join(separator)), /200 lines/);
  }
  assert.equal(await f.memory.read(scope), lines);
  assert.deepEqual((await f.memory.list(scope)).map(item => item.path), ['MEMORY.md']);
});

test('configured memory limits may tighten but never exceed hard limits, with no partial files on failure', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const tight = new MemoryStore(f.root, { memoryIndexLines: 2, memoryIndexBytes: 9 });
  await assert.rejects(tight.write(scope, 'MEMORY.md', '中'.repeat(4)), /UTF-8 bytes/);
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
  await tight.write(scope, 'MEMORY.md', '中\n中');
  await assert.rejects(tight.write(scope, 'MEMORY.md', 'a\nb\nc'), /2 lines/);
  assert.equal(await tight.read(scope), '中\n中');
  const loose = new MemoryStore(f.root, { memoryIndexLines: 1000, memoryIndexBytes: 1000000 });
  await assert.rejects(loose.write(scope, 'MEMORY.md', 'x'.repeat(25601)), /25600 UTF-8 bytes/);
  assert.throws(() => new MemoryStore(f.root, { memoryIndexLines: 0, memoryIndexBytes: 1 }), /Invalid memory limit/);
});

test('topic writes are atomic, nested, bounded, serialized in call order, and preserve UTF-8/BOM', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await Promise.all(Array.from({ length: 20 }, (_, index) => f.memory.write(scope, 'topics/environment.md', `Revision ${index}`)));
  assert.equal(await f.memory.read(scope, 'topics/environment.md'), 'Revision 19');
  const exact = '😀'.repeat(65536);
  await f.memory.write(scope, 'big.md', exact);
  assert.equal(await f.memory.read(scope, 'big.md'), exact);
  await assert.rejects(f.memory.write(scope, 'big.md', exact + 'a'), /262144 UTF-8 bytes/);
  assert.equal(await f.memory.read(scope, 'big.md'), exact);
  await f.memory.write(scope, 'bom.md', '\ufeffkeep the BOM');
  assert.equal(await f.memory.read(scope, 'bom.md'), '\ufeffkeep the BOM');
  const files = await f.memory.list(scope);
  assert.deepEqual(files.map(item => item.path), ['big.md', 'bom.md', 'topics/environment.md']);
  assert.ok(files.every(item => item.updatedAt > 0));
  assert.equal(files[0]!.bytes, 256 * 1024);
  assert.ok(!(await readdir(scopePath(f.root))).some(name => name.startsWith('.homeagent-tmp-')));
  if (process.platform !== 'win32') assert.equal((await stat(path.join(scopePath(f.root), 'big.md'))).mode & 0o777, 0o600);
});

test('independent store instances serialize writes to the same scope', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const other = new MemoryStore(f.root);
  await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? other : f.memory).write(scope, 'shared.md', `Revision ${index}`)));
  assert.equal(await f.memory.read(scope, 'shared.md'), 'Revision 19');
});

test('root, ancestor, scope, and nested directory junctions cannot redirect reads or writes', async t => {
  for (const level of ['root', 'ancestor', 'scope', 'topic']) await t.test(level, async () => {
    const f = await fixture();
    try {
      let memory = f.memory;
      let location: string;
      if (level === 'ancestor') {
        const ancestor = path.join(f.directory, 'container');
        memory = new MemoryStore(path.join(ancestor, 'memory'));
        await memory.write(scope, 'topics/note.md', 'inside');
        location = ancestor;
      } else {
        await memory.write(scope, 'topics/note.md', 'inside');
        location = level === 'root' ? f.root : level === 'scope' ? scopePath(f.root) : path.join(scopePath(f.root), 'topics');
      }
      const redirect = path.join(f.outside, 'redirect');
      await rename(location, redirect);
      await symlink(redirect, location, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(memory.read(scope, 'topics/note.md'), /Unsafe memory/);
      await assert.rejects(memory.write(scope, 'topics/note.md', 'outside change'), /Unsafe memory/);
      await assert.rejects(memory.list(scope), /Unsafe memory/);
      if (level !== 'topic') await assert.rejects(memory.prefix(scope), /Unsafe memory/);
      assert.ok(!(await readFile(path.join(redirect, level === 'root' ? path.basename(scopePath(f.root)) : '',
        level === 'root' || level === 'scope' ? 'topics' : '', level === 'ancestor' ? 'memory' : '',
        level === 'ancestor' ? path.basename(scopePath(f.root)) : '', level === 'ancestor' ? 'topics' : '', 'note.md'), 'utf8')).includes('outside change'));
    } finally { await f.cleanup(); }
  });
});

test('a Windows 8.3 alias of the memory root names the same directory instead of a junction', async t => {
  if (process.platform !== 'win32') return t.skip('8.3 aliases only exist on Windows');
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'homeagent-v2-memory-alias-')));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const shortPath = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f = New-Object -ComObject Scripting.FileSystemObject; $f.GetFolder($env:HA_DIR).ShortPath'],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, HA_DIR: directory } }).trim();
  if (!shortPath || shortPath.toLowerCase() === directory.toLowerCase()) return t.skip('this volume does not generate 8.3 aliases');
  const memory = new MemoryStore(path.join(shortPath, 'memory'));
  await memory.write(scope, 'topics/note.md', 'alias body');
  assert.equal(await memory.read(scope, 'topics/note.md'), 'alias body');
  assert.deepEqual((await memory.list(scope)).map(item => item.path), ['topics/note.md']);
});

test('symlinks and hard links in the final file are refused, preserving external content', async t => {
  for (const kind of ['symlink', 'hardlink']) await t.test(kind, async () => {
    const f = await fixture();
    try {
      await f.memory.write(scope, 'MEMORY.md', 'safe');
      const outside = path.join(f.outside, 'secret.md'); await writeFile(outside, 'external secret');
      const location = path.join(scopePath(f.root), 'topic.md');
      if (kind === 'hardlink') await link(outside, location);
      else {
        try { await symlink(outside, location, 'file'); }
        catch (error) {
          // Non-developer-mode Windows may forbid file symlinks; junctions are tested above regardless.
          if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
          throw error;
        }
      }
      await assert.rejects(f.memory.read(scope, 'topic.md'), /Unsafe memory file/);
      await assert.rejects(f.memory.write(scope, 'topic.md', 'changed'), /Unsafe memory file/);
      await assert.rejects(f.memory.list(scope), /Unsafe memory/);
      assert.equal(await readFile(outside, 'utf8'), 'external secret');
    } finally { await f.cleanup(); }
  });
});

test('oversized or invalid UTF-8 on disk is rejected instead of injected into the prefix', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.memory.write(scope, 'MEMORY.md', 'safe');
  const filename = path.join(scopePath(f.root), 'MEMORY.md');
  await writeFile(filename, '中'.repeat(9000));
  await assert.rejects(f.memory.read(scope), /byte limit/);
  await assert.rejects(f.memory.prefix(scope), /byte limit/);
  await writeFile(filename, Buffer.from([0xff, 0xfe, 0xff]));
  await assert.rejects(f.memory.read(scope), /encoded data/);
  await writeFile(filename, Array(201).fill('x').join('\n'));
  await assert.rejects(f.memory.read(scope), /200 lines/);
});

test('prompt prefix is stable, separates alert fingerprints, and bounds multibyte alert text', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.memory.write(scope, 'MEMORY.md', 'Project invariants\n- See topics/environment.md');
  await f.memory.write(scope, 'recent-alerts.md', 'fingerprint: ci-failure-123');
  const first = await f.memory.prefix(scope);
  assert.equal(await new MemoryStore(f.root).prefix(scope), first);
  await f.memory.write(scope, 'unrelated.md', 'Not part of the prompt');
  assert.equal(await f.memory.prefix(scope), first);
  assert.match(first, /# Recent notification fingerprints \(48 hours\)\nfingerprint: ci-failure-123/);
  assert.equal(await f.memory.prefix(scope, ''), first.replace('fingerprint: ci-failure-123', '(none)'));
  const huge = await f.memory.prefix(scope, '中😀'.repeat(10000));
  assert.ok(!huge.includes('\ufffd'));
  assert.ok(Buffer.byteLength(huge) < 17 * 1024);
  assert.ok(!first.includes(f.root));
});

test('compaction durably archives the entire session and detailed recap before returning valid smaller groups', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const original = session(); const before = structuredClone(original);
  const compacted = await f.memory.archiveAndCompact(scope, original);
  assert.deepEqual(original, before, 'the caller controls when to persist compacted messages');
  assert.ok(compacted.length < original.messages.length);
  assert.equal(compacted[0]!.role, 'user');
  assertCompleteBatches(compacted);
  const files = await f.memory.list(scope);
  assert.equal(files.length, 2);
  const archived = files.find(item => item.path.endsWith('.json'))!;
  const recap = files.find(item => item.path.endsWith('.md'))!;
  assert.deepEqual(JSON.parse(await f.memory.read(scope, archived.path)), original);
  const details = await f.memory.read(scope, recap.path);
  assert.match(details, /Request 0/);
  assert.match(details, /Diagnostic outcome 14 b/);
  assert.match(details, /read_0_a/);
  assert.match(details, /0-a.ts/);
  assert.match(details, /Message 75: assistant/);
  assert.ok(compacted[0]!.content.includes(archived.path));
  assert.ok(compacted[0]!.content.includes(recap.path));
  await assert.rejects(f.memory.write(scope, archived.path, '{}'), /read-only/);
  await assert.rejects(f.memory.write(scope, recap.path, 'changed'), /read-only/);
});

test('waiting approvals and unresolved batches remain exact and do not compact or archive', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const waiting = session(); waiting.status = 'waiting_approval';
  const unresolved = session(); unresolved.messages.push({ role: 'assistant', content: 'Awaiting approval', toolCalls: [
    { id: 'pending', name: 'git_push', args: { branch: 'main' } },
  ] });
  const interrupted = structuredClone(unresolved); interrupted.messages.push({ role: 'user', content: 'Later reply' });
  for (const item of [waiting, unresolved, interrupted]) {
    assert.deepEqual(await f.memory.archiveAndCompact(scope, item), item.messages);
    assert.deepEqual(await f.memory.list(scope), []);
  }
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
});

test('compaction refuses wrong scopes and orphan/duplicate tool results without discarding messages', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const original = session();
  await assert.rejects(f.memory.archiveAndCompact('other', original), /scope/);
  const orphan = session([{ role: 'user', content: 'request' }, { role: 'tool', content: 'orphan', toolCallId: 'missing' }]);
  await assert.rejects(f.memory.archiveAndCompact(scope, orphan), /tool results/);
  const duplicate = session([{ role: 'user', content: 'request' }, { role: 'assistant', content: '', toolCalls: [
    { id: 'same', name: 'read_file', args: {} }, { id: 'same', name: 'read_file', args: {} },
  ] }]);
  await assert.rejects(f.memory.archiveAndCompact(scope, duplicate), /tool calls/);
  assert.deepEqual(await f.memory.list(scope), []);
});

test('a failed archive write never returns truncation or changes the session', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.memory.write(scope, 'MEMORY.md', 'Important invariant');
  const archives = path.join(scopePath(f.root), 'archives');
  await symlink(f.outside, archives, process.platform === 'win32' ? 'junction' : 'dir');
  const original = session(); const before = structuredClone(original);
  await assert.rejects(f.memory.archiveAndCompact(scope, original), /Unsafe memory directory/);
  assert.deepEqual(original, before);
  assert.deepEqual(await readdir(f.outside), []);
  assert.equal(await f.memory.read(scope), 'Important invariant');
});

test('failure to persist the detailed recap also prevents truncation, even after full archival', async t => {
  const f = await fixture(); t.after(f.cleanup);
  // Inject a disk fault at the storage boundary; verifies ordering rather than just output structure.
  const internal = f.memory as unknown as { writeFile: (...args: any[]) => Promise<void> };
  const originalWrite = internal.writeFile.bind(f.memory);
  let writes = 0;
  internal.writeFile = async (...args) => {
    writes++;
    if (writes === 2) throw new Error('Simulated disk full during recap');
    await originalWrite(...args);
  };
  const original = session(); const before = structuredClone(original);
  await assert.rejects(f.memory.archiveAndCompact(scope, original), /Simulated disk full/);
  assert.deepEqual(original, before);
  const files = await f.memory.list(scope);
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(await f.memory.read(scope, files[0]!.path)), original);
});

test('large completed groups are archived intact even when the retained context must omit the entire group', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const original = session([
    { role: 'user', content: 'Inspect the large log' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'large', name: 'read_file', args: { path: 'large.log' } }] },
    { role: 'tool', toolCallId: 'large', content: 'Full log data. '.repeat(50000) },
  ]);
  const compacted = await f.memory.archiveAndCompact(scope, original);
  assertCompleteBatches(compacted);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) < 16000);
  const archived = (await f.memory.list(scope)).find(item => item.path.endsWith('.json'))!;
  assert.deepEqual(JSON.parse(await f.memory.read(scope, archived.path)), original);
});
