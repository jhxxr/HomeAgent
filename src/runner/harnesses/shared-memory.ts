import { constants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { spawnOwnedProcess, stopOwnedProcess } from '../process-tree.js';
import { localGitArgs, localGitEnvironment } from './local-git.js';

export const SHARED_MEMORY_FILES = ['MEMORY.md', 'env-gotchas.md', 'recent-alerts.md'] as const;
export type SharedMemoryFile = typeof SHARED_MEMORY_FILES[number];
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
const MAX_NOTE_BYTES = 64 * 1024;
const MAX_ALERTS = 200;
const RECENT_ALERT_WINDOW_MS = 48 * 60 * 60 * 1000;
const SYNC_STATE_FILE = '.ha-memory-sync.json';
const MAX_SYNC_STATE_BYTES = 8192;
const syncStateSchema = z.object({
  version: z.literal(1), primaryRoot: z.string().min(1).max(8192),
  hashes: z.object({ 'MEMORY.md': z.string().regex(/^[a-f0-9]{64}$/).optional(),
    'env-gotchas.md': z.string().regex(/^[a-f0-9]{64}$/).optional(),
    'recent-alerts.md': z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
}).strict();

const recentAlertSchema = z.object({
  fingerprint: z.string().min(1).max(256), level: z.enum(['info', 'warn', 'critical']),
  title: z.string().min(1).max(512), body: z.string().min(1).max(16384), createdAt: z.number().int().positive(),
}).strict();
const recentAlertsSchema = z.array(recentAlertSchema).max(MAX_ALERTS);
export interface RecentAlertInput { fingerprint: string; level: 'info' | 'warn' | 'critical'; title: string; body: string; createdAt?: number }

const defaults: Record<SharedMemoryFile, string> = {
  'MEMORY.md': '# Shared project memory\n\nKeep this index concise; add durable findings and pointers to the supporting notes below.\n',
  'env-gotchas.md': '# Environment gotchas\n',
  'recent-alerts.md': '[]\n',
};
const writeQueues = new Map<string, Promise<void>>();

const digest = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
function validateContent(file: SharedMemoryFile, content: string) {
  if (content.includes('\0')) throw new Error('Shared memory cannot contain NUL characters');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (file === 'MEMORY.md') {
    if (bytes > MEMORY_INDEX_MAX_BYTES) throw new Error(`MEMORY.md exceeds ${MEMORY_INDEX_MAX_BYTES} UTF-8 bytes`);
    const parts = content === '' ? [] : content.split(/\r\n|\n|\r/);
    const lineCount = parts.length - (parts.length > 0 && /(?:\r\n|\n|\r)$/.test(content) ? 1 : 0);
    if (lineCount > MEMORY_INDEX_MAX_LINES) throw new Error(`MEMORY.md exceeds ${MEMORY_INDEX_MAX_LINES} lines`);
  } else if (bytes > MAX_NOTE_BYTES) throw new Error(`${file} exceeds ${MAX_NOTE_BYTES} UTF-8 bytes`);
  if (file === 'recent-alerts.md') {
    let parsed: unknown;
    try { parsed = JSON.parse(content); } catch { throw new Error('recent-alerts.md must contain a JSON array'); }
    recentAlertsSchema.parse(parsed);
  }
}

async function realDirectory(directory: string, create = false): Promise<string> {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const component of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(current).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
      stat = await lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing symbolic-link or non-directory shared memory path: ${current}`);
  }
  return realpath(absolute);
}

async function memoryDirectory(worktreePath: string, create: boolean) {
  const root = await realDirectory(worktreePath);
  const directory = path.join(root, '.homeagent');
  const resolved = await realDirectory(directory, create);
  return { root, directory: resolved };
}

async function boundedRead(filename: string, maxBytes: number, label: string): Promise<string | undefined> {
  let before;
  try { before = await lstat(filename); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error(`Refusing unsafe shared memory file: ${label}`);
  if (before.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  const noFollow = (constants as typeof constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const handle = await open(filename, constants.O_RDONLY | noFollow);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`Refusing unsafe shared memory file: ${label}`);
    // A file may grow after stat. Never let readFile allocate according to that growth.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
  } finally { await handle.close(); }
}

async function safeRead(filename: string, file: SharedMemoryFile): Promise<string | undefined> {
  const content = await boundedRead(filename, file === 'MEMORY.md' ? MEMORY_INDEX_MAX_BYTES : MAX_NOTE_BYTES, file);
  if (content !== undefined) validateContent(file, content);
  return content;
}

async function serializeWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  writeQueues.set(key, current);
  await previous;
  try { return await task(); }
  finally {
    release();
    if (writeQueues.get(key) === current) writeQueues.delete(key);
  }
}

async function atomicWrite(directory: string, filename: string, content: string) {
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || await realpath(directory) !== directory) throw new Error('.homeagent directory changed during write');
  const existing = await lstat(filename).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) throw new Error(`Refusing unsafe shared memory file: ${path.basename(filename)}`);
  const temporary = path.join(directory, `.ha-${randomBytes(12).toString('hex')}.tmp`);
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    const currentDirectory = await lstat(directory);
    if (currentDirectory.isSymbolicLink() || currentDirectory.dev !== directoryStat.dev || currentDirectory.ino !== directoryStat.ino || await realpath(directory) !== directory) throw new Error('.homeagent directory changed during write');
    const current = await lstat(filename).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
    if (current && (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1) ||
        current?.dev !== existing?.dev || current?.ino !== existing?.ino || current?.mtimeMs !== existing?.mtimeMs || current?.size !== existing?.size) {
      throw new Error(`Shared memory changed during write: ${path.basename(filename)}`);
    }
    await rename(temporary, filename);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function gitText(cwd: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    let output = Buffer.alloc(0), failure: Error | undefined;
    const child = spawnOwnedProcess('git', localGitArgs(args), { cwd, shell: false, windowsHide: true, env: localGitEnvironment() });
    const timer = setTimeout(() => {
      failure = new Error('Git worktree lookup timed out');
      void stopOwnedProcess(child).catch(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    }, 5_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (output.byteLength + chunk.byteLength > 64 * 1024) {
        failure = new Error('Git worktree lookup output exceeds limit');
        void stopOwnedProcess(child).catch(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
      } else output = Buffer.concat([output, chunk]);
    });
    child.stderr?.on('data', () => {});
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timer);
      if (failure) { reject(failure); return; }
      if (code !== 0) { reject(new Error('Unable to locate the primary Git worktree')); return; }
      resolve(output.toString('utf8'));
    });
  });
}

async function primaryWorktree(worktreeRoot: string) {
  const marker = await lstat(path.join(worktreeRoot, '.git'));
  if (marker.isSymbolicLink() || !marker.isDirectory() && (!marker.isFile() || marker.nlink !== 1)) throw new Error('Worktree Git directory marker is unsafe');
  const output = await gitText(worktreeRoot, ['worktree', 'list', '--porcelain', '-z']);
  const roots = output.split('\0\0').map(block => block.split('\0').find(field => field.startsWith('worktree '))?.slice('worktree '.length)).filter((value): value is string => !!value);
  if (!roots[0] || !roots.some(root => path.relative(path.resolve(root), worktreeRoot) === '')) throw new Error('Git does not register this worktree in the shared repository');
  const primary = await realDirectory(roots[0]);
  if (primary !== worktreeRoot) {
    const primaryMarker = await lstat(path.join(primary, '.git')).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Primary worktree has no Git directory marker');
      throw error;
    });
    if (primaryMarker.isSymbolicLink() || !primaryMarker.isDirectory() && (!primaryMarker.isFile() || primaryMarker.nlink !== 1)) throw new Error('Primary worktree Git directory marker is unsafe');
    const common = await realpath((await gitText(worktreeRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
    const primaryCommon = await realpath((await gitText(primary, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
    if (path.relative(common, primaryCommon) !== '') throw new Error('Primary worktree Git directory belongs to another repository');
  }
  const gitRoot = path.resolve((await gitText(primary, ['rev-parse', '--show-toplevel'])).trim());
  if (path.relative(primary, gitRoot) !== '') throw new Error('Primary worktree Git root has changed');
  return primary;
}

function pruneAlerts(content: string, now = Date.now()) {
  const parsed = recentAlertsSchema.parse(JSON.parse(content));
  const cutoff = now - RECENT_ALERT_WINDOW_MS;
  return parsed.filter(item => item.createdAt >= cutoff && item.createdAt <= now).slice(-MAX_ALERTS);
}

function encodeAlerts(rows: z.infer<typeof recentAlertsSchema>) {
  const pretty = `${JSON.stringify(rows, null, 2)}\n`;
  return Buffer.byteLength(pretty) <= MAX_NOTE_BYTES ? pretty : `${JSON.stringify(rows)}\n`;
}

interface MemoryAccess {
  sync(file: SharedMemoryFile, fallback?: string, replacement?: string): Promise<string | undefined>;
}

async function withSharedMemory<T>(worktreePath: string, task: (access: MemoryAccess) => Promise<T>, files: readonly SharedMemoryFile[] = SHARED_MEMORY_FILES): Promise<T> {
  const root = await realDirectory(worktreePath);
  const primary = await primaryWorktree(root);
  const source = await memoryDirectory(primary, true);
  const local = primary === root ? source : await memoryDirectory(root, true);
  // All worktrees in this Runner serialize against one canonical directory.
  return serializeWrite(source.directory, async () => {
    const statePath = path.join(local.directory, SYNC_STATE_FILE);
    const stateText = primary === root ? undefined : await boundedRead(statePath, MAX_SYNC_STATE_BYTES, SYNC_STATE_FILE);
    const state: z.infer<typeof syncStateSchema> = stateText === undefined
      ? { version: 1, primaryRoot: primary, hashes: {} } : syncStateSchema.parse(JSON.parse(stateText));
    if (state.primaryRoot !== primary) throw new Error('Shared memory synchronization state belongs to another repository');
    const snapshotOf = async (file: SharedMemoryFile) => {
      const sourcePath = path.join(source.directory, file), localPath = path.join(local.directory, file);
      const shared = await safeRead(sourcePath, file);
      const snapshot = primary === root ? shared : await safeRead(localPath, file);
      let content = shared ?? snapshot;
      if (primary !== root && shared !== undefined && snapshot !== undefined && shared !== snapshot) {
        const baseline = state.hashes[file];
        if (baseline === digest(shared)) content = snapshot;
        else if (baseline === digest(snapshot) || baseline === undefined && snapshot === defaults[file]) content = shared;
        else throw new Error(`Shared memory conflict in ${file}; preserve and reconcile ${sourcePath} and ${localPath}`);
      }
      return { sourcePath, localPath, shared, snapshot, content };
    };
    // Validate the complete requested batch before publishing its first note or
    // updating its baseline. A later unsafe/conflicting note must not leave a
    // successful-looking partial synchronization behind.
    for (const file of files) await snapshotOf(file);
    const access: MemoryAccess = { sync: async (file, fallback, replacement) => {
      const { sourcePath, localPath, shared, snapshot, content: current } = await snapshotOf(file);
      let content = current ?? fallback;
      if (replacement !== undefined) content = replacement;
      if (content === undefined) return undefined;
      validateContent(file, content);
      // Recheck native CLI edits before publishing either side of the snapshot.
      if (content !== shared) {
        if (await safeRead(sourcePath, file) !== shared) throw new Error(`Shared memory conflict during write: ${file}`);
        await atomicWrite(source.directory, sourcePath, content);
      }
      if (primary !== root) {
        if (content !== snapshot) {
          if (await safeRead(localPath, file) !== snapshot) throw new Error(`Shared memory conflict during write: ${file}`);
          await atomicWrite(local.directory, localPath, content);
        }
        const hash = digest(content);
        if (state.hashes[file] !== hash) {
          state.hashes[file] = hash;
          await atomicWrite(local.directory, statePath, JSON.stringify(state));
        }
      }
      return content;
    } };
    return task(access);
  });
}

export interface EnsureSharedMemoryOptions {
  /** Seed a previously absent index from a Server mirror; never overwrite local knowledge. */
  initialIndex?: string;
}

/** Reconciles plain-file snapshots with the primary worktree; never edits agent instructions. */
export async function ensureSharedMemory(worktreePath: string, options: EnsureSharedMemoryOptions = {}): Promise<{ index: string }> {
  if (options.initialIndex !== undefined) validateContent('MEMORY.md', options.initialIndex);
  const index = await withSharedMemory(worktreePath, async memory => {
    let index = '';
    for (const file of SHARED_MEMORY_FILES) {
      const content = (await memory.sync(file, file === 'MEMORY.md' ? options.initialIndex ?? defaults[file] : defaults[file]))!;
      if (file === 'MEMORY.md') index = content;
      if (file === 'recent-alerts.md') {
        const pruned = encodeAlerts(pruneAlerts(content));
        if (pruned !== content) await memory.sync(file, undefined, pruned);
      }
    }
    return index;
  });
  return { index: `Shared project memory (.homeagent/MEMORY.md):\n${index ?? ''}` };
}

export async function readSharedMemory(worktreePath: string, file: SharedMemoryFile = 'MEMORY.md'): Promise<string> {
  if (!SHARED_MEMORY_FILES.includes(file)) throw new Error('Unsupported shared memory file');
  return withSharedMemory(worktreePath, async memory => {
    let selected = '';
    // Runtime reads the index at turn completion. Publish native edits to its
    // supporting notes at the same boundary, before another session starts.
    for (const note of SHARED_MEMORY_FILES) {
      const content = await memory.sync(note);
      if (note === file) selected = content ?? '';
    }
    return selected;
  });
}

export async function writeSharedMemory(worktreePath: string, file: SharedMemoryFile, content: string): Promise<void> {
  if (!SHARED_MEMORY_FILES.includes(file)) throw new Error('Unsupported shared memory file');
  validateContent(file, content);
  await withSharedMemory(worktreePath, async memory => { await memory.sync(file, undefined, content); }, [file]);
}

/** Stores a deduplicated alert ledger and removes entries older than 48 hours. */
export async function recordRecentAlert(worktreePath: string, input: RecentAlertInput): Promise<void> {
  const alert = recentAlertSchema.parse({ ...input, createdAt: input.createdAt ?? Date.now() });
  await withSharedMemory(worktreePath, async memory => {
    const content = await memory.sync('recent-alerts.md', defaults['recent-alerts.md']);
    const now = Date.now();
    const rows = pruneAlerts(content!, now);
    if (alert.createdAt >= now - RECENT_ALERT_WINDOW_MS && alert.createdAt <= now) {
      const existing = rows.findIndex(item => item.fingerprint === alert.fingerprint);
      if (existing >= 0) rows.splice(existing, 1);
      rows.push(alert);
    }
    rows.splice(0, Math.max(0, rows.length - MAX_ALERTS));
    let encoded = encodeAlerts(rows);
    while (Buffer.byteLength(encoded) > MAX_NOTE_BYTES && rows.length > 1) {
      rows.shift();
      encoded = encodeAlerts(rows);
    }
    await memory.sync('recent-alerts.md', undefined, encoded);
  }, ['recent-alerts.md']);
}
