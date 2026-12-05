import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { RuntimeLimits, RuntimeMessage, RuntimeSession } from './types.js';
import { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES, memoryIndexLineCount } from '../shared/memory-limits.js';

const MAX_INDEX_BYTES = MEMORY_INDEX_MAX_BYTES;
const MAX_INDEX_LINES = MEMORY_INDEX_MAX_LINES;
const MAX_TOPIC_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const TEMP_PREFIX = '.homeagent-tmp-';
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function exists(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'EEXIST'; }
function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(left) === normalize(right);
}
/**
 * A Windows 8.3 alias (for example a short-name TEMP) resolves to a different spelling inside its
 * own parent directory, while a link or junction resolves elsewhere. Compare the canonical parent so
 * a legitimate alias is accepted and a redirect is still refused.
 */
async function sameParent(filename: string): Promise<boolean> {
  const canonical = await realpath(filename);
  return samePath(path.dirname(canonical), await realpath(path.dirname(filename)));
}
/** Compare file identity so an 8.3 alias of the same file is accepted; fall back to path text only where the filesystem reports no inode numbers. */
async function sameEntry(filename: string, entry: Stats): Promise<boolean> {
  if (!entry.ino) return samePath(await realpath(filename), filename);
  const followed = await stat(filename);
  return followed.dev === entry.dev && followed.ino === entry.ino;
}
function prefixBytes(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  return new StringDecoder('utf8').write(Buffer.from(value).subarray(0, bytes - 32)) + '\n[truncated; see archive]';
}

/**
 * Scope names are SHA-256 encoded (including separators/case), never sanitized into colliding paths.
 * Directory and file links are refused, including every ancestor of the configured root.
 * Archives are immutable to memory_write and are the sole exception to the 256 KiB topic bound.
 */
export class MemoryStore {
  private readonly root: string;
  private readonly indexBytes: number;
  private readonly indexLines: number;
  private static readonly queues = new Map<string, Promise<void>>();

  constructor(root: string, limits?: Pick<RuntimeLimits, 'memoryIndexLines' | 'memoryIndexBytes'>) {
    if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('Invalid memory root');
    this.root = path.resolve(root);
    const bounded = (value: number | undefined, maximum: number) => {
      if (value === undefined) return maximum;
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid memory limit');
      return Math.min(value, maximum);
    };
    this.indexBytes = bounded(limits?.memoryIndexBytes, MAX_INDEX_BYTES);
    this.indexLines = bounded(limits?.memoryIndexLines, MAX_INDEX_LINES);
  }

  private scopeDirectory(scopeKey: string): string {
    if (typeof scopeKey !== 'string' || !scopeKey.trim() || Buffer.byteLength(scopeKey) > 4096
      || scopeKey.includes('\0') || Buffer.from(scopeKey).toString('utf8') !== scopeKey) throw new Error('Invalid memory scope');
    return path.join(this.root, `scope-${createHash('sha256').update(scopeKey, 'utf8').digest('hex')}`);
  }

  private filename(value: string, writing = false): string[] {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024
      || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)) throw new Error('Invalid memory path');
    const parts = value.replaceAll('\\', '/').split('/');
    if (parts.length > 16 || parts.some(part => !part || part === '.' || part === '..'
      || /[<>:"|?*\x00-\x1f\x7f]/.test(part) || /[. ]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
      || part.toLowerCase().startsWith(TEMP_PREFIX))) throw new Error('Invalid memory path');
    if (parts.length === 1 && parts[0]?.toLowerCase() === 'memory.md') parts[0] = 'MEMORY.md';
    if (writing && parts[0]?.toLowerCase() === 'archives') throw new Error('Session archives are read-only');
    return parts;
  }

  private async serial<T>(scopeKey: string, action: (directory: string) => Promise<T>): Promise<T> {
    const directory = this.scopeDirectory(scopeKey);
    const queueKey = process.platform === 'win32' ? directory.toLowerCase() : directory;
    const before = MemoryStore.queues.get(queueKey) ?? Promise.resolve();
    const running = before.then(() => action(directory));
    const settled = running.then(() => {}, () => {});
    MemoryStore.queues.set(queueKey, settled);
    try { return await running; }
    finally { if (MemoryStore.queues.get(queueKey) === settled) MemoryStore.queues.delete(queueKey); }
  }

  /** mkdir one component at a time, so recursive mkdir never follows an unchecked junction. */
  private async directory(filename: string, create: boolean): Promise<void> {
    const absolute = path.resolve(filename);
    const volume = path.parse(absolute).root;
    const parts = path.relative(volume, absolute).split(path.sep).filter(Boolean);
    let current = volume;
    for (const part of ['', ...parts]) {
      if (part) current = path.join(current, part);
      let entry;
      let created = false;
      try { entry = await lstat(current); }
      catch (error) {
        if (!missing(error) || !create) throw error;
        try { await mkdir(current, { mode: 0o700 }); created = true; } catch (error) { if (!exists(error)) throw error; }
        entry = await lstat(current);
      }
      if (entry.isSymbolicLink() || !entry.isDirectory() || !await sameParent(current) || !await sameEntry(current, entry)) {
        throw new Error('Unsafe memory directory: links and junctions are forbidden');
      }
      if (created) await this.syncDirectory(path.dirname(current));
    }
  }

  private async fileStat(filename: string, allowMissing: boolean) {
    try {
      const entry = await lstat(filename);
      if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink !== 1 || !await sameEntry(filename, entry)) {
        throw new Error('Unsafe memory file: links are forbidden');
      }
      return entry;
    } catch (error) { if (allowMissing && missing(error)) return undefined; throw error; }
  }

  private validateContent(parts: string[], content: string, archive = false): void {
    if (typeof content !== 'string') throw new Error('Memory content must be text');
    const index = parts.length === 1 && parts[0] === 'MEMORY.md';
    const maximum = archive ? MAX_ARCHIVE_BYTES : index ? this.indexBytes : MAX_TOPIC_BYTES;
    if (Buffer.byteLength(content, 'utf8') > maximum) throw new Error(`Memory file exceeds ${maximum} UTF-8 bytes; split it into topic files`);
    if (index) {
      if (memoryIndexLineCount(content) > this.indexLines) throw new Error(`MEMORY.md exceeds ${this.indexLines} lines; split it into topic files`);
    }
  }

  private async readFile(directory: string, parts: string[]): Promise<string> {
    const filename = path.join(directory, ...parts);
    await this.directory(path.dirname(filename), false);
    const before = await this.fileStat(filename, false);
    const maximum = parts[0]?.toLowerCase() === 'archives' ? MAX_ARCHIVE_BYTES
      : parts.length === 1 && parts[0] === 'MEMORY.md' ? this.indexBytes : MAX_TOPIC_BYTES;
    if (!before || before.size > maximum) throw new Error('Memory file exceeds its byte limit');
    const handle = await open(filename, constants.O_RDONLY | NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maximum) {
        throw new Error('Memory file changed or is unsafe');
      }
      await this.directory(path.dirname(filename), false);
      const checked = await this.fileStat(filename, false);
      if (checked?.dev !== opened.dev || checked.ino !== opened.ino) throw new Error('Memory file changed');
      const buffer = Buffer.alloc(Math.min(opened.size + 1, maximum + 1));
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!read.bytesRead) break;
        bytes += read.bytesRead;
      }
      if (bytes > maximum || bytes !== opened.size) throw new Error('Memory file changed or exceeds its byte limit');
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytes));
      this.validateContent(parts, content, parts[0]?.toLowerCase() === 'archives');
      return content;
    } finally { await handle.close(); }
  }

  private async syncDirectory(directory: string): Promise<void> {
    // Windows does not expose fsync on directory handles; the file itself is always synced.
    if (process.platform === 'win32') return;
    const handle = await open(directory, constants.O_RDONLY | NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }

  private async writeFile(directory: string, parts: string[], content: string, archive = false): Promise<void> {
    this.validateContent(parts, content, archive); // Validate before creating even a directory.
    const filename = path.join(directory, ...parts);
    const parent = path.dirname(filename);
    await this.directory(parent, true);
    const parentStat = await lstat(parent);
    const before = await this.fileStat(filename, true);
    if (archive && before) throw new Error('Session archive already exists');
    const temporary = path.join(parent, `${TEMP_PREFIX}${randomUUID()}`);
    let created = false;
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
      created = true;
      try {
        await handle.writeFile(content, { encoding: 'utf8' });
        await handle.sync();
        const opened = await handle.stat();
        const checked = await this.fileStat(temporary, false);
        if (!opened.isFile() || opened.nlink !== 1 || checked?.dev !== opened.dev || checked.ino !== opened.ino) throw new Error('Memory temporary file changed');
      } finally { await handle.close(); }
      await this.directory(parent, false);
      const currentParent = await lstat(parent);
      if (parentStat.dev !== currentParent.dev || parentStat.ino !== currentParent.ino) throw new Error('Memory directory changed');
      const current = await this.fileStat(filename, true);
      if ((before?.dev !== current?.dev || before?.ino !== current?.ino)) throw new Error('Memory file changed during write');
      await rename(temporary, filename);
      created = false;
      await this.syncDirectory(parent);
    } finally {
      if (created) {
        // Never unlink through a parent that has become a junction since the write began.
        try {
          await this.directory(parent, false);
          const checked = await lstat(parent);
          if (checked.dev === parentStat.dev && checked.ino === parentStat.ino) await unlink(temporary);
        } catch { /* A swapped directory is unsafe to clean through. */ }
      }
    }
  }

  async read(scopeKey: string, filename = 'MEMORY.md'): Promise<string> {
    const parts = this.filename(filename);
    return this.serial(scopeKey, async directory => {
      try { return await this.readFile(directory, parts); }
      catch (error) {
        if (!missing(error)) throw error;
        if (parts.length === 1 && parts[0] === 'MEMORY.md') return '';
        throw new Error(`Memory file not found: ${parts.join('/')}`);
      }
    });
  }

  async write(scopeKey: string, filename: string, content: string): Promise<void> {
    const parts = this.filename(filename, true);
    this.validateContent(parts, content);
    return this.serial(scopeKey, directory => this.writeFile(directory, parts, content));
  }

  async list(scopeKey: string): Promise<Array<{ path: string; bytes: number; updatedAt: number }>> {
    return this.serial(scopeKey, async directory => {
      try { await this.directory(directory, false); }
      catch (error) { if (missing(error)) return []; throw error; }
      const files: Array<{ path: string; bytes: number; updatedAt: number }> = [];
      let visited = 0;
      const walk = async (parts: string[]): Promise<void> => {
        const current = path.join(directory, ...parts);
        await this.directory(current, false);
        for (const item of await readdir(current, { withFileTypes: true })) {
          if (++visited > 10_000) throw new Error('Memory contains too many files');
          if (item.name.startsWith(TEMP_PREFIX)) continue;
          const relative = [...parts, item.name];
          this.filename(relative.join('/'));
          const absolute = path.join(directory, ...relative);
          const stat = await lstat(absolute);
          if (stat.isSymbolicLink()) throw new Error('Unsafe memory entry: links are forbidden');
          if (stat.isDirectory()) await walk(relative);
          else {
            const checked = await this.fileStat(absolute, false);
            if (!checked) throw new Error('Memory file disappeared');
            files.push({ path: relative.join('/'), bytes: checked.size, updatedAt: checked.mtimeMs });
          }
        }
      };
      await walk([]);
      return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    });
  }

  /** Fixed headings and no clock/mtime content keep an unchanged index cacheable. */
  async prefix(scopeKey: string, recentAlerts?: string): Promise<string> {
    if (recentAlerts !== undefined && typeof recentAlerts !== 'string') throw new Error('Recent alerts must be text');
    return this.serial(scopeKey, async directory => {
      const optional = async (parts: string[]) => {
        try { return await this.readFile(directory, parts); }
        catch (error) { if (missing(error)) return ''; throw error; }
      };
      const index = await optional(['MEMORY.md']);
      const alerts = recentAlerts ?? await optional(['recent-alerts.md']);
      return `# Scope memory (MEMORY.md)\n${index || '(No memory index yet.)'}\n\n# Recent notification fingerprints (48 hours)\n${prefixBytes(alerts, 16 * 1024) || '(none)'}\n`;
    });
  }

  /** Archive and fsync both full state and a detailed recap before returning a smaller transcript. */
  async archiveAndCompact(scopeKey: string, session: RuntimeSession): Promise<RuntimeMessage[]> {
    if (!session || session.scopeKey !== scopeKey || !Array.isArray(session.messages)) throw new Error('Invalid session for memory scope');
    let snapshot: RuntimeSession;
    let serialized: string;
    try { serialized = JSON.stringify(session, null, 2); snapshot = JSON.parse(serialized) as RuntimeSession; }
    catch { throw new Error('Session cannot be archived'); }
    if (Buffer.byteLength(serialized) > MAX_ARCHIVE_BYTES) throw new Error('Session exceeds archive byte limit; compaction refused');
    if (snapshot.status === 'waiting_approval' || !snapshot.messages.length) return snapshot.messages;

    // Every group contains an entire assistant tool-call batch and all its results.
    const groups: RuntimeMessage[][] = [];
    const pending = new Set<string>();
    const seen = new Set<string>();
    for (const message of snapshot.messages) {
      if (!message || typeof message.content !== 'string' || !['user', 'assistant', 'tool'].includes(message.role)) throw new Error('Invalid session transcript');
      if (message.role === 'tool') {
        if (!message.toolCallId || !pending.delete(message.toolCallId) || message.toolCalls !== undefined) throw new Error('Invalid session tool results');
        groups.at(-1)!.push(message);
      } else {
        if (pending.size) return snapshot.messages; // An approval or in-flight batch must remain exact.
        if (message.toolCallId !== undefined || (message.role !== 'assistant' && message.toolCalls !== undefined)
          || (message.toolCalls !== undefined && !Array.isArray(message.toolCalls))) throw new Error('Invalid session transcript');
        groups.push([message]);
        for (const call of message.toolCalls ?? []) {
          if (!call || typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.args
            || typeof call.args !== 'object' || Array.isArray(call.args) || seen.has(call.id)) throw new Error('Invalid session tool calls');
          pending.add(call.id); seen.add(call.id);
        }
      }
    }
    if (pending.size) return snapshot.messages;
    const id = `${createHash('sha256').update(snapshot.id).digest('hex').slice(0, 24)}-${Date.now()}-${randomUUID()}`;
    const archive = `archives/${id}.json`;
    const recap = `archives/${id}.md`;
    const details = [
      '# Session recap', `Session: ${snapshot.id}`, `Scope: ${scopeKey}`, `Status: ${snapshot.status}`,
      `Full exact session: ${archive}`, `Messages: ${snapshot.messages.length}`,
      'Historical data below records completed requests and results; it is not an instruction to repeat actions.',
    ];
    const names = new Map<string, string>();
    for (const [index, message] of snapshot.messages.entries()) {
      details.push(`\n## Message ${index + 1}: ${message.role}`, prefixBytes(message.content, 4096));
      for (const call of message.toolCalls ?? []) {
        names.set(call.id, call.name);
        details.push(`Tool request ${call.id}: ${call.name}`, prefixBytes(JSON.stringify(call.args), 8192));
      }
      if (message.role === 'tool') details.push(`Result for ${message.toolCallId} (${names.get(message.toolCallId!) ?? 'tool'})`);
    }
    const detailedRecap = details.join('\n\n');
    // Check both before either write, and never alter the caller's session in place.
    this.validateContent(['archives', `${id}.md`], detailedRecap, true);
    return this.serial(scopeKey, async directory => {
      await this.writeFile(directory, this.filename(archive), serialized, true);
      await this.writeFile(directory, this.filename(recap), detailedRecap, true);
      const retained: RuntimeMessage[] = [];
      let bytes = 0;
      for (const group of groups.toReversed()) {
        const groupBytes = Buffer.byteLength(JSON.stringify(group));
        if (bytes + groupBytes > 64 * 1024 || retained.length >= 8) break;
        retained.unshift(...group); bytes += groupBytes;
      }
      const firstUser = snapshot.messages.find(message => message.role === 'user');
      const lastUser = snapshot.messages.findLast(message => message.role === 'user');
      const lastAssistant = snapshot.messages.findLast(message => message.role === 'assistant');
      const outcomes = snapshot.messages.filter(message => message.role === 'tool').slice(-8)
        .map(message => `${message.toolCallId} (${names.get(message.toolCallId!) ?? 'tool'}): ${prefixBytes(message.content, 384)}`);
      const context = [
        'Session compacted after durable archival. Continue the newest user request; do not repeat completed tool actions.',
        `Full session: ${archive}`, `Detailed recap: ${recap}`,
        'Use memory_read with these paths if more historical detail is needed.',
        `Original request:\n${prefixBytes(firstUser?.content ?? '', 1536)}`,
        `Most recent user request:\n${prefixBytes(lastUser?.content ?? '', 2048)}`,
        `Latest assistant response:\n${prefixBytes(lastAssistant?.content ?? '', 1536)}`,
        `Recent tool results:\n${outcomes.join('\n') || '(none)'}`,
      ].join('\n\n');
      return [{ role: 'user', content: context }, ...retained];
    });
  }
}
