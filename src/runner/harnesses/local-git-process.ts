import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnOwnedProcess, spawnWindowsGitSession, stopOwnedProcess } from '../process-tree.js';
import { localGitArgs, localGitEnvironment } from './local-git.js';

interface GitOptions {
  signal?: AbortSignal;
  input?: Buffer;
  index?: string;
  timeoutMs: number;
  maxBytes: number;
}
interface GitResult { code: number; stdout: Buffer; stderr: string }
const environment = () => ({ ...localGitEnvironment(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' });

// A session is restricted to one sequential Runner operation. Concurrent
// worktrees never share pipes; there is no global pool or idle daemon.
interface Session { host?: WindowsGitHost; ended: boolean }
const sessions = new AsyncLocalStorage<Session>();

export async function withLocalGitSession<T>(run: () => Promise<T>): Promise<T> {
  if (process.platform !== 'win32' || sessions.getStore()?.ended === false) return run();
  const session: Session = { ended: false };
  try { return await sessions.run(session, run); }
  finally { session.ended = true; await session.host?.close(); }
}
export function gitOperation<A extends unknown[], T>(run: (...args: A) => Promise<T>) {
  return (...args: A) => withLocalGitSession(() => run(...args));
}

class WindowsGitHost {
  readonly child = spawnWindowsGitSession(environment());
  readonly closed: Promise<void>;
  busy = false;
  private diagnostic = '';
  constructor() {
    this.closed = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.stderr.on('data', (chunk: Buffer) => { this.diagnostic = (this.diagnostic + chunk.toString()).slice(-1024); });
    // Handle errors between requests as well. A broken channel is never
    // restarted to retry a command whose side effects may already exist.
    const failed = (error: Error) => {
      this.diagnostic ||= error.message;
      if (this.child.pid && !this.child.killed && this.child.exitCode === null) this.child.kill();
    };
    this.child.on('error', failed);
    this.child.stdin.on('error', failed);
    this.child.stdout.on('error', failed);
    this.child.stderr.on('error', failed);
  }
  failure() { return new Error(`Git supervisor closed before acknowledging the command: ${this.diagnostic.trim() || 'inspect the worktree before retrying'}`); }
  async close() {
    if (this.child.stdin.writable) this.child.stdin.end(Buffer.alloc(4));
    const timeout = setTimeout(() => this.child.kill(), 2000).unref();
    try { await this.closed; } finally { clearTimeout(timeout); }
  }
}

/** Only for fixed, non-interactive local Git plumbing, never arbitrary tools. */
export function runLocalGit(cwd: string, args: string[], options: GitOptions): Promise<GitResult> {
  const { signal, input, index, timeoutMs, maxBytes } = options;
  signal?.throwIfAborted();
  const argv = localGitArgs(args);
  const session = sessions.getStore();
  let header: Buffer | undefined;
  if (session) {
    if (session.ended) throw new Error('Git session has ended');
    const fields = [cwd, index ?? '', ...argv];
    if (fields.some(value => value.includes('\0'))) throw new Error('Invalid NUL in Git request');
    header = Buffer.from(fields.join('\0'));
    if (header.length > 256 * 1024 || (input?.length ?? 0) > 8 * 1024 * 1024) throw new Error('Git request exceeds limit');
    if (session.host?.busy) throw new Error('Concurrent commands in one Git session');
  }
  const host = session ? (session.host ??= new WindowsGitHost()) : undefined;
  const child = host?.child ?? spawnOwnedProcess('git', argv, {
    cwd, shell: false, windowsHide: true, env: { ...environment(), ...(index ? { GIT_INDEX_FILE: index } : {}) },
  });
  if (host) host.busy = true;
  return new Promise<GitResult>((resolve, reject) => {
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let total = 0, errorBytes = 0, failure: Error | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      // A paused readable with a partial frame can otherwise prevent Node's
      // close event even after the supervisor and its Job are both gone.
      if (host) { child.stdout.off('readable', read); child.stdout.resume(); }
      void stopOwnedProcess(child).catch(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    };
    const abort = () => stop(signal?.reason instanceof Error ? signal.reason : new Error('Git command aborted'));
    const timer = setTimeout(() => stop(new Error('Git command timed out')), timeoutMs);
    const consume = (bytes: Buffer, isError: boolean) => {
      if ((total += bytes.length) > maxBytes) return stop(new Error('Git command output exceeds limit'));
      if (!isError) stdout.push(bytes);
      else if (errorBytes < 65536) { stderr.push(bytes.subarray(0, 65536 - errorBytes)); errorBytes += bytes.length; }
    };
    const finish = (code: number) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.off('close', onClose);
      if (host) {
        host.busy = false;
        child.stdout.off('readable', read);
        if (failure) session!.host = undefined;
      }
      if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
    };
    const onClose = (code: number | null) => {
      if (host) failure ??= host.failure();
      finish(code ?? -1);
    };
    // The host frames stdout/stderr separately. Read exact byte counts even
    // when a pipe splits the length field or coalesces multiple chunks.
    let size: number | undefined;
    const read = () => {
      while (!failure) {
        if (size === undefined) {
          const field = child.stdout.read(4) as Buffer | null;
          if (!field) return;
          if (field.length !== 4) return stop(new Error('Incomplete Git response header'));
          size = field.readInt32LE();
          if (Math.abs(size) > 16384) return stop(new Error('Invalid Git response frame'));
        }
        const length = Math.abs(size) || 4;
        const data = child.stdout.read(length) as Buffer | null;
        if (!data) return;
        if (data.length !== length) return stop(new Error('Incomplete Git response'));
        if (size === 0) return finish(data.readInt32LE());
        consume(data, size < 0);
        size = undefined;
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (host && (!child.stdin.writable || child.exitCode !== null)) {
      stop(host.failure());
      void host.closed.then(() => onClose(null));
      return;
    }
    child.once('close', onClose);
    if (host && header) {
      child.stdout.on('readable', read);
      const sizes = Buffer.alloc(8);
      sizes.writeInt32LE(header.length); sizes.writeInt32LE(input?.length ?? 0, 4);
      child.stdin.write(sizes); child.stdin.write(header);
      if (input?.length) child.stdin.write(input);
    } else {
      child.once('error', error => { failure ??= error; });
      child.stdin.on('error', stop); child.stdout.on('error', stop); child.stderr.on('error', stop);
      child.stdout.on('data', chunk => consume(chunk, false)); child.stderr.on('data', chunk => consume(chunk, true));
      child.stdin.end(input);
    }
    if (signal?.aborted) abort();
  });
}
