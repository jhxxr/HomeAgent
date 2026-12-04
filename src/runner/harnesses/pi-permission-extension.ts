import { connect, type Socket } from 'node:net';

const IPC_TIMEOUT_MS = 70_000;
const MAX_IPC_RESPONSE_BYTES = 8 * 1024;
const MAX_STDIO_REQUEST_BYTES = 64 * 1024;
const PERMISSION_COMMAND = 'ha-read-permission-gate-v1';

interface BoundBridgeEnvironment {
  HA_RUNNER_IPC_PATH: string;
  HA_RUNNER_IPC_TOKEN: string;
  HA_EVENT_ID: string;
  HA_SESSION_ID: string;
  HA_SCOPE_KEY: string;
}

interface PermissionResponse {
  ok: boolean;
  decision?: 'allow' | 'deny' | 'defer';
  message?: string;
}

interface AskPermissionAction {
  kind: 'ask_permission';
  toolName: 'Read';
  toolArgs: { file_path: string };
  riskReason: string;
}

interface PiToolCallEvent {
  toolName?: unknown;
  input?: unknown;
}

type PiToolCallResult = { block: true; reason: string } | undefined;
type PermissionRequester = (env: NodeJS.ProcessEnv, action: AskPermissionAction) => Promise<PermissionResponse>;

function validEnvironment(raw: NodeJS.ProcessEnv): BoundBridgeEnvironment {
  const env = {
    HA_RUNNER_IPC_PATH: raw.HA_RUNNER_IPC_PATH,
    HA_RUNNER_IPC_TOKEN: raw.HA_RUNNER_IPC_TOKEN,
    HA_EVENT_ID: raw.HA_EVENT_ID,
    HA_SESSION_ID: raw.HA_SESSION_ID,
    HA_SCOPE_KEY: raw.HA_SCOPE_KEY,
  };
  if (typeof env.HA_RUNNER_IPC_PATH !== 'string' || env.HA_RUNNER_IPC_PATH.length < 1 || env.HA_RUNNER_IPC_PATH.length > 512 || /[\0\r\n]/.test(env.HA_RUNNER_IPC_PATH)) throw new Error('Invalid HomeAgent IPC environment');
  if (typeof env.HA_RUNNER_IPC_TOKEN !== 'string' || env.HA_RUNNER_IPC_TOKEN.length < 32 || env.HA_RUNNER_IPC_TOKEN.length > 256 || /[\0\r\n]/.test(env.HA_RUNNER_IPC_TOKEN)) throw new Error('Invalid HomeAgent IPC environment');
  if (typeof env.HA_EVENT_ID !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(env.HA_EVENT_ID)) throw new Error('Invalid HomeAgent IPC environment');
  if (typeof env.HA_SESSION_ID !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(env.HA_SESSION_ID)) throw new Error('Invalid HomeAgent IPC environment');
  if (typeof env.HA_SCOPE_KEY !== 'string' || env.HA_SCOPE_KEY.length < 1 || env.HA_SCOPE_KEY.length > 4096 || /[\0\r\n]/.test(env.HA_SCOPE_KEY)) throw new Error('Invalid HomeAgent IPC environment');
  return env as BoundBridgeEnvironment;
}

function parsePermissionResponse(value: unknown): PermissionResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid HomeAgent permission response');
  const response = value as Record<string, unknown>;
  if (Object.keys(response).some(key => !['ok', 'decision', 'message'].includes(key)) || typeof response.ok !== 'boolean') throw new Error('Invalid HomeAgent permission response');
  if (response.decision !== undefined && response.decision !== 'allow' && response.decision !== 'deny' && response.decision !== 'defer') throw new Error('Invalid HomeAgent permission response');
  if (response.message !== undefined && (typeof response.message !== 'string' || response.message.length > 4096)) throw new Error('Invalid HomeAgent permission response');
  return {
    ok: response.ok,
    ...(response.decision !== undefined ? { decision: response.decision } : {}),
    ...(response.message !== undefined ? { message: response.message } : {}),
  } as PermissionResponse;
}

/** Minimal one-request Runner IPC client used by this trusted Pi extension. */
export function callPiPermissionIpc(rawEnv: NodeJS.ProcessEnv, action: AskPermissionAction): Promise<PermissionResponse> {
  const env = validEnvironment(rawEnv);
  const body = Buffer.from(`${JSON.stringify({
    token: env.HA_RUNNER_IPC_TOKEN,
    eventId: env.HA_EVENT_ID,
    sessionId: env.HA_SESSION_ID,
    scopeKey: env.HA_SCOPE_KEY,
    action,
  })}\n`);
  if (body.byteLength > MAX_STDIO_REQUEST_BYTES) return Promise.reject(new Error('HomeAgent permission request exceeds transport limit'));

  return new Promise((resolve, reject) => {
    let socket: Socket;
    try { socket = connect(env.HA_RUNNER_IPC_PATH); }
    catch { reject(new Error('HomeAgent permission bridge unavailable')); return; }
    socket.setTimeout(IPC_TIMEOUT_MS, () => socket.destroy(new Error('HomeAgent permission bridge timeout')));
    let bytes = Buffer.alloc(0);
    let settled = false;
    const finish = (error?: Error, response?: PermissionResponse) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(response!);
    };
    socket.once('error', () => finish(new Error('HomeAgent permission bridge unavailable')));
    socket.once('end', () => finish(new Error('HomeAgent permission bridge closed without a response')));
    socket.once('close', () => finish(new Error('HomeAgent permission bridge closed without a response')));
    socket.on('data', (chunk: Buffer | string) => {
      bytes = Buffer.concat([bytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (bytes.byteLength > MAX_IPC_RESPONSE_BYTES) { finish(new Error('HomeAgent permission response exceeds transport limit')); return; }
      const newline = bytes.indexOf(0x0a);
      if (newline < 0) return;
      if (newline !== bytes.byteLength - 1) { finish(new Error('Malformed HomeAgent permission response')); return; }
      try { finish(undefined, parsePermissionResponse(JSON.parse(bytes.subarray(0, newline).toString('utf8')))); }
      catch { finish(new Error('Malformed HomeAgent permission response')); }
    });
    socket.once('connect', () => socket.write(body));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isAllowDecision(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).some(key => !['ok', 'decision', 'message'].includes(key))) return false;
  return value.ok === true && value.decision === 'allow' && (value.message === undefined || (typeof value.message === 'string' && value.message.length <= 4096));
}

export function createPiReadPermissionHandler(
  env: NodeJS.ProcessEnv = process.env,
  requestPermission: PermissionRequester = callPiPermissionIpc,
): (event: PiToolCallEvent) => Promise<PiToolCallResult> {
  return async event => {
    if (event?.toolName !== 'read') return { block: true, reason: 'HomeAgent only permits the native read tool.' };
    if (!isRecord(event.input) || typeof event.input.path !== 'string' || !event.input.path || event.input.path.length > 4096 || /[\0\r\n]/.test(event.input.path)) {
      return { block: true, reason: 'HomeAgent could not verify this file read.' };
    }
    // Pi expands these spellings before reading, while Runner policy resolves
    // literal filesystem paths. Never approve a different path from the one the
    // native tool would open (including @, home, URL and Windows shell aliases).
    const filePath = event.input.path;
    if (filePath.startsWith('@') || /^~(?:[\\/]|$)/.test(filePath) || filePath.startsWith('file://')
      || /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(filePath)
      || process.platform === 'win32' && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/i.test(filePath)) {
      return { block: true, reason: 'HomeAgent requires a literal file path for this read.' };
    }
    try {
      const response = await requestPermission(env, {
        kind: 'ask_permission',
        toolName: 'Read',
        toolArgs: { file_path: event.input.path },
        riskReason: 'Pi requested a file read.',
      });
      if (isAllowDecision(response)) return undefined;
    } catch {
      // IPC and malformed responses are denials, never implicit permission.
    }
    return { block: true, reason: 'HomeAgent denied or could not verify this file read.' };
  };
}

export interface PiPermissionExtensionApi {
  on(event: 'tool_call', handler: (event: PiToolCallEvent) => Promise<PiToolCallResult>): void;
  registerCommand(name: string, options: { description: string; handler: () => void }): void;
}

export function registerPiPermissionExtension(
  pi: PiPermissionExtensionApi,
  env: NodeJS.ProcessEnv = process.env,
  requestPermission: PermissionRequester = callPiPermissionIpc,
): void {
  pi.registerCommand(PERMISSION_COMMAND, {
    description: 'HomeAgent read-permission gate readiness check.',
    handler: () => {},
  });
  pi.on('tool_call', createPiReadPermissionHandler(env, requestPermission));
}

export default function piPermissionExtension(pi: PiPermissionExtensionApi): void {
  registerPiPermissionExtension(pi);
}
