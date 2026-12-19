import type { ChildProcess } from 'node:child_process';
import { AppError } from '../../shared/protocol.js';
import { failureCategory } from './turn-usage.js';
import { spawnOwnedProcess, stopOwnedProcess } from '../process-tree.js';
import { record, type HarnessTurnOptions, type SpawnSpec } from './types.js';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_PENDING = 32;

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // A deadline/exit can occur before the adapter starts awaiting this promise.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Harness operation failed');
}

async function terminateTree(child: ChildProcess): Promise<void> {
  await stopOwnedProcess(child);
  // The POSIX helper returns early after the leader exits. Its descendants may
  // still hold inherited pipe handles, so always clean up the owned group too.
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

async function untilClosed(closed: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([closed.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), milliseconds); })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Bounded JSONL transport. Protocol handlers never run on stderr. */
export class HarnessProcess {
  readonly child: ReturnType<typeof spawnOwnedProcess>;
  readonly deferredSignal = deferred<void>();
  private readonly failed = deferred<never>();
  private readonly closed = deferred<void>();
  private readonly pending = new Map<string | number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; style: 'codex' | 'pi'; method: string }>();
  private handler: (message: Record<string, unknown>) => void | Promise<void> = () => {};
  private partial = Buffer.alloc(0);
  private outputBytes = 0;
  private handlers = 0;
  private sequence = 0;
  private error?: Error;
  private closing = false;
  private expectedEnd = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private readonly deadline: NodeJS.Timeout;
  private readonly deferredPoll: NodeJS.Timeout;
  private readonly onAbort: () => void;

  constructor(spec: SpawnSpec, args: string[], private readonly options: HarnessTurnOptions, env: NodeJS.ProcessEnv) {
    this.child = spawnOwnedProcess(spec.command, [...spec.prefixArgs, ...args], {
      cwd: options.worktreePath, env, shell: false, windowsHide: true,
    });
    this.onAbort = () => {
      // Runner aborts the owned process after persisting a cold approval. That
      // interruption still returns a resumable deferred turn to the caller.
      if (options.wasDeferredRef.deferred) { this.deferredSignal.resolve(); return; }
      const error = new Error('Harness turn cancelled'); error.name = 'AbortError'; this.fail(error);
    };
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
    this.deadline = setTimeout(() => this.fail(new AppError('harness_timeout', 'Harness turn timed out', 408)), options.timeoutMs ?? 900000);
    this.deferredPoll = setInterval(() => {
      if (options.wasDeferredRef.deferred) this.deferredSignal.resolve();
    }, 25);
    this.child.stdout.on('data', (data: Buffer) => this.consume(data));
    this.child.stderr.on('data', (data: Buffer) => {
      this.outputBytes += data.length;
      if (this.outputBytes > MAX_OUTPUT_BYTES) this.fail(new Error('Harness output exceeds limit'));
    });
    this.child.stdin.on('error', error => { if (!this.closing && !this.expectedEnd) this.fail(error); });
    this.child.on('error', error => this.fail(error));
    this.child.stdout.on('error', error => this.fail(error));
    this.child.once('close', (code, signal) => {
      this.exitCode = code; this.exitSignal = signal;
      if (this.partial.length && !this.closing) this.parseLine(this.partial);
      this.partial = Buffer.alloc(0);
      if (!this.closing && !this.expectedEnd) this.fail(new Error(`Harness exited before completing the turn (code ${code ?? signal ?? 'unknown'})`));
      this.closed.resolve();
    });
    if (options.signal?.aborted) this.onAbort();
    if (options.wasDeferredRef.deferred) this.deferredSignal.resolve();
  }

  onMessage(handler: (message: Record<string, unknown>) => void | Promise<void>): void { this.handler = handler; }
  markComplete(): void { this.expectedEnd = true; }
  race<T>(promise: Promise<T>): Promise<T> { return Promise.race([promise, this.failed.promise]); }

  fail(error: unknown): void {
    if (this.error || this.closing) return;
    this.error = asError(error);
    this.failed.reject(this.error);
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(this.error); }
    this.pending.clear();
  }

  send(message: Record<string, unknown>): void {
    if (this.error) throw this.error;
    if (this.closing || this.child.stdin.destroyed || this.child.stdin.writableEnded) throw new Error('Harness input is closed');
    const data = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(data) > MAX_LINE_BYTES || this.child.stdin.writableLength > MAX_LINE_BYTES) throw new Error('Harness input exceeds limit');
    this.child.stdin.write(data);
  }

  request(style: 'codex' | 'pi', method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new Error('Too many pending harness requests'));
    const id = `ha-${++this.sequence}`;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new AppError('harness_timeout', `Harness RPC timed out: ${method}`, 408)), this.options.rpcTimeoutMs ?? 30000);
      this.pending.set(id, { resolve, reject, timer, style, method });
      try { this.send(style === 'codex' ? { id, method, params } : { ...params, id, type: method }); }
      catch (error) { this.fail(error); }
    });
    return this.race(promise);
  }

  private consume(data: Buffer): void {
    if (this.closing || this.error) return;
    this.outputBytes += data.length;
    if (this.outputBytes > MAX_OUTPUT_BYTES) { this.fail(new Error('Harness output exceeds limit')); return; }
    let start = 0;
    for (;;) {
      const end = data.indexOf(10, start);
      if (end < 0) break;
      const length = this.partial.length + end - start;
      if (length > MAX_LINE_BYTES) { this.fail(new Error('Harness JSON line exceeds limit')); return; }
      const line = this.partial.length ? Buffer.concat([this.partial, data.subarray(start, end)]) : data.subarray(start, end);
      this.partial = Buffer.alloc(0);
      this.parseLine(line);
      if (this.error) return;
      start = end + 1;
    }
    if (this.partial.length + data.length - start > MAX_LINE_BYTES) { this.fail(new Error('Harness JSON line exceeds limit')); return; }
    if (start < data.length) this.partial = Buffer.concat([this.partial, data.subarray(start)]);
  }

  private parseLine(line: Buffer): void {
    if (this.error || !line.toString('utf8').trim()) return;
    try {
      const message = record(JSON.parse(line.toString('utf8')));
      const id = message.id;
      if ((typeof id === 'string' || typeof id === 'number') && !message.method && this.pending.has(id)) {
        const pending = this.pending.get(id)!;
        this.pending.delete(id); clearTimeout(pending.timer);
        if (pending.style === 'pi' ? message.type !== 'response' || message.command !== pending.method || message.success !== true : 'error' in message || !('result' in message)) {
          if (message.error) {
            const details = message.error as { code?: unknown; message?: unknown };
            this.options.onFailureCategory?.(failureCategory(message.error, details.code, details.message));
          }
          const error = new Error(`Harness RPC failed: ${pending.method}`); pending.reject(error); this.fail(error); return;
        }
        try { pending.resolve(record(pending.style === 'pi' ? message.data ?? {} : message.result)); }
        catch (error) { pending.reject(asError(error)); this.fail(error); }
        return;
      }
      if (!message.method && message.type === undefined && 'error' in message) throw new Error('Harness RPC returned an uncorrelated error');
      if (message.type === 'response' && message.success === false) throw new Error('Harness RPC returned an uncorrelated error');
      if (++this.handlers > MAX_PENDING) throw new Error('Too many concurrent harness events');
      let result: void | Promise<void>;
      try { result = this.handler(message); }
      catch (error) { this.handlers--; throw error; }
      if (result && typeof result.then === 'function') {
        void result.catch(error => this.fail(error)).finally(() => { this.handlers--; });
      } else this.handlers--;
    } catch (error) {
      this.fail(error instanceof SyntaxError ? new Error('Harness emitted invalid JSON') : error);
    }
  }

  async close(success: boolean, wasDeferred: boolean, interrupt?: Record<string, unknown>): Promise<void> {
    if (this.closing) return;
    if (interrupt && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      // Cancellation already rejected the transport; interruption is best effort.
      this.child.stdin.write(JSON.stringify(interrupt) + '\n');
    }
    this.closing = true;
    clearTimeout(this.deadline); clearInterval(this.deferredPoll);
    this.options.signal?.removeEventListener('abort', this.onAbort);
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Harness closed')); }
    this.pending.clear();
    this.child.stdin.end();
    const graceful = await untilClosed(this.closed.promise, this.options.shutdownGraceMs ?? 1000);
    if (!graceful && process.platform !== 'win32' && this.child.pid && (!success || wasDeferred)) {
      try { process.kill(-this.child.pid, 'SIGINT'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      await untilClosed(this.closed.promise, 200);
    }
    await terminateTree(this.child);
    if (!await untilClosed(this.closed.promise, 5000)) throw new Error('Harness process tree did not stop');
    if (success && !wasDeferred) {
      if (this.error) throw this.error;
      if (!graceful) throw new Error('Harness did not exit after completing the turn');
      if (this.exitCode !== 0 || this.exitSignal) throw new Error(`Harness exited unsuccessfully (code ${this.exitCode ?? this.exitSignal})`);
    }
  }
}

/** Local CLI metadata only; bounded output is never logged or forwarded to the Server. */
export async function queryHarness(spec: SpawnSpec, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal }): Promise<string> {
  options.signal?.throwIfAborted();
  const limit = options.maxBytes ?? 256 * 1024;
  const child = spawnOwnedProcess(spec.command, [...spec.prefixArgs, ...args], {
    env: options.env ?? process.env, cwd: options.cwd, shell: false, windowsHide: true,
  });
  const done = deferred<string>();
  const closed = deferred<void>();
  let output = Buffer.alloc(0);
  let total = 0;
  let failure: Error | undefined;
  const fail = (error: Error) => { failure ??= error; done.reject(error); };
  const timer = setTimeout(() => fail(new Error('Harness query timed out')), options.timeoutMs ?? 5000);
  const abort = () => fail(options.signal?.reason instanceof Error ? options.signal.reason : new Error('Harness query cancelled'));
  options.signal?.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', () => {});
  child.on('error', fail);
  child.stdout.on('data', (data: Buffer) => {
    total += data.length;
    if (total > limit) fail(new Error('Harness query output exceeds limit'));
    else output = Buffer.concat([output, data]);
  });
  child.stderr.on('data', (data: Buffer) => { total += data.length; if (total > limit) fail(new Error('Harness query output exceeds limit')); });
  child.once('close', code => {
    if (code !== 0) fail(new Error('Harness query failed'));
    if (!failure) done.resolve(output.toString('utf8'));
    closed.resolve();
  });
  child.stdin.end();
  try { return await done.promise; }
  finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
    await terminateTree(child);
    if (!await untilClosed(closed.promise, 5000)) throw new Error('Harness query process did not stop');
  }
}

/** A version probe uses the same owned process tree, but its output is text. */
export async function probeHarnessVersion(spec: SpawnSpec, options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number }): Promise<string> {
  const output = await queryHarness(spec, ['--version'], { ...options, maxBytes: 16384 });
  const version = output.trim().split(/\r?\n/)[0];
  if (!version || Buffer.byteLength(version) > 256 || /[\0\r\n]/.test(version)) throw new Error('Invalid harness version');
  return version;
}
