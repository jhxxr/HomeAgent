import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, unlink } from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { bridgeActionSchema, type BridgeAction } from '../../shared/protocol-v2.js';

const requestSchema = z.object({
  token: z.string().min(32).max(256),
  eventId: z.string().uuid(),
  sessionId: z.string().uuid(),
  scopeKey: z.string().min(1).max(4096).refine(value => !/[\0\r\n]/.test(value)),
  action: bridgeActionSchema,
}).strict();
const responseSchema = z.object({
  ok: z.boolean(),
  decision: z.enum(['allow', 'deny', 'defer']).optional(),
  message: z.string().max(4096).optional(),
}).strict();

export type LocalIpcActionResult = z.infer<typeof responseSchema>;
export interface LocalIpcOptions {
  eventId: string;
  sessionId: string;
  scopeKey: string;
  onAction(action: BridgeAction): Promise<LocalIpcActionResult>;
  signal?: AbortSignal;
}
export interface LocalIpcHandle { ipcPath: string; token: string; close(): Promise<void> }

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024;
const MAX_CONNECTIONS = 32;
const SOCKET_TIMEOUT_MS = 5_000;
// Permission decisions can spend 45 seconds in the server's hot approval window.
const ACTION_TIMEOUT_MS = 65_000;

function socketAddress() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\homeagent-${randomBytes(16).toString('hex')}`;
  const address = path.join(os.tmpdir(), `ha-${randomBytes(16).toString('hex')}.sock`);
  if (Buffer.byteLength(address) > 100) throw new Error('Temporary directory path is too long for a local socket');
  return address;
}

function rejectSocket(socket: Socket, message = 'Invalid or unauthorized bridge request') {
  if (socket.destroyed) return;
  if (socket.writableEnded) { socket.destroy(); return; }
  const response = Buffer.from(`${JSON.stringify({ ok: false, decision: 'deny', message })}\n`);
  if (response.byteLength > MAX_RESPONSE_BYTES) { socket.destroy(); return; }
  socket.end(response, () => socket.destroy());
}

/** Starts a one-request-per-connection, context-bound local bridge endpoint. */
export async function createLocalIpc(options: LocalIpcOptions): Promise<LocalIpcHandle> {
  const context = z.object({
    eventId: z.string().uuid(), sessionId: z.string().uuid(),
    scopeKey: z.string().min(1).max(4096).refine(value => !/[\0\r\n]/.test(value)),
  }).strict().parse({ eventId: options.eventId, sessionId: options.sessionId, scopeKey: options.scopeKey });
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('Local IPC startup aborted');

  const ipcPath = socketAddress();
  const token = randomBytes(32).toString('hex');
  const active = new Set<Socket>();
  let closed = false;
  let listenInProgress = false;
  let closePromise: Promise<void> | undefined;
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    // Even refused connections must handle asynchronous write/reset errors.
    socket.on('error', () => socket.destroy());
    if (closed || active.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
    active.add(socket);
    let bytes = Buffer.alloc(0);
    let handled = false;
    let cancelAction: (() => void) | undefined;
    // Absolute deadlines also bound clients which send a byte before each idle timeout.
    let timer = setTimeout(() => {
      handled = true;
      bytes = Buffer.alloc(0);
      rejectSocket(socket, 'Bridge request timed out');
    }, SOCKET_TIMEOUT_MS).unref();
    const finish = () => { clearTimeout(timer); cancelAction?.(); active.delete(socket); };
    socket.once('close', finish);
    socket.once('end', () => {
      if (!handled) { handled = true; rejectSocket(socket, 'Incomplete bridge request'); }
    });
    socket.on('data', (chunk: Buffer | string) => {
      if (socket.destroyed) return;
      if (handled) { cancelAction?.(); rejectSocket(socket, 'Only one bridge request is allowed per connection'); return; }
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes.byteLength + incoming.byteLength > MAX_REQUEST_BYTES) {
        handled = true;
        bytes = Buffer.alloc(0);
        clearTimeout(timer);
        rejectSocket(socket, 'Bridge request exceeds transport limit');
        return;
      }
      bytes = Buffer.concat([bytes, incoming]);
      const newline = bytes.indexOf(0x0a);
      if (newline < 0) return;
      handled = true;
      clearTimeout(timer);
      if (newline !== bytes.byteLength - 1) { rejectSocket(socket); return; }
      const raw = bytes.subarray(0, newline);
      bytes = Buffer.alloc(0);
      void (async () => {
        let request: z.infer<typeof requestSchema>;
        try { request = requestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))); }
        catch { rejectSocket(socket); return; }
        const supplied = Buffer.from(request.token, 'utf8');
        const expected = Buffer.from(token, 'utf8');
        if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected) ||
            request.eventId !== context.eventId || request.sessionId !== context.sessionId || request.scopeKey !== context.scopeKey) {
          rejectSocket(socket);
          return;
        }
        try {
          const interrupted = new Promise<never>((_resolve, reject) => {
            cancelAction = () => reject(new Error('Bridge connection closed'));
            timer = setTimeout(() => reject(new Error('Action timed out')), ACTION_TIMEOUT_MS).unref();
          });
          const result = await Promise.race([
            // Defer dispatch until the cancellation branch is installed, including synchronous failures.
            Promise.resolve().then(() => {
              if (closed || socket.destroyed) throw new Error('Bridge connection closed');
              return options.onAction(request.action);
            }),
            interrupted,
          ]);
          const response = responseSchema.parse(result);
          const encoded = Buffer.from(`${JSON.stringify(response)}\n`);
          if (encoded.byteLength > MAX_RESPONSE_BYTES) { rejectSocket(socket, 'Bridge response exceeds transport limit'); return; }
          if (!socket.destroyed) socket.end(encoded, () => socket.destroy());
        } catch {
          rejectSocket(socket, 'Runner action failed or timed out');
        } finally { clearTimeout(timer); cancelAction = undefined; }
      })();
    });
  });

  const removeAbort = () => options.signal?.removeEventListener('abort', onAbort);
  const close = () => {
    if (closePromise) return closePromise;
    closed = true;
    removeAbort();
    for (const socket of active) socket.destroy();
    closePromise = new Promise<void>((resolve, reject) => {
      const stopListening = () => server.close(error => error ? reject(error) : resolve());
      // listening can already be true before the listening event is emitted.
      // Closing in that gap suppresses the event and strands startup's promise.
      if (listenInProgress) {
        const onListening = () => { listenInProgress = false; server.off('error', onError); stopListening(); };
        const onError = () => { listenInProgress = false; server.off('listening', onListening); resolve(); };
        server.once('listening', onListening);
        server.once('error', onError);
      } else if (server.listening) stopListening();
      else resolve();
    }).then(async () => {
      if (process.platform !== 'win32') {
        try {
          const stat = await lstat(ipcPath);
          if (!stat.isSymbolicLink() && stat.isSocket()) await unlink(ipcPath);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    });
    return closePromise;
  };
  const onAbort = () => { void close().catch(() => {}); };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { listenInProgress = false; server.off('listening', onListening); reject(error); };
      const onListening = () => { listenInProgress = false; server.off('error', onError); resolve(); };
      listenInProgress = true;
      server.once('error', onError);
      server.once('listening', onListening);
      try { server.listen(ipcPath); }
      catch (error) { onError(error instanceof Error ? error : new Error('Local IPC listen failed')); }
    });
    if (options.signal?.aborted) { await close(); throw options.signal.reason ?? new Error('Local IPC startup aborted'); }
    if (process.platform !== 'win32') await chmod(ipcPath, 0o600);
    if (options.signal?.aborted) { await close(); throw options.signal.reason ?? new Error('Local IPC startup aborted'); }
  } catch (error) {
    removeAbort();
    await close().catch(() => {});
    throw error;
  }

  return { ipcPath, token, close };
}
