import { connect, type Socket } from 'node:net';
import { isAbsolute, relative } from 'node:path';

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

type AskPermissionAction = { kind: 'ask_permission'; riskReason: string } & (
  | { toolName: 'Read'; toolArgs: { file_path: string } }
  | { toolName: 'Write'; toolArgs: { file_path: string; content: string } }
  | { toolName: 'Edit'; toolArgs: { file_path: string; old_string: string; new_string: string; edit_count?: number } }
  | { toolName: 'Bash'; toolArgs: { command: string } }
);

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

const UNKNOWN_TOOL = 'HomeAgent does not permit this Pi tool.';

function editStrings(input: Record<string, unknown>) {
  // Pi 1.8 supplies a prepared edits array; older versions supply one pair.
  if (input.edits === undefined) {
    return typeof input.oldText === 'string' && typeof input.newText === 'string'
      ? { old_string: input.oldText, new_string: input.newText } : undefined;
  }
  if (!Array.isArray(input.edits) || !input.edits.length || input.oldText !== undefined || input.newText !== undefined) return undefined;
  const before: string[] = [], after: string[] = [];
  for (const edit of input.edits) {
    if (!isRecord(edit) || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') return undefined;
    before.push(edit.oldText);
    after.push(edit.newText);
  }
  if (before.length === 1) return { old_string: before[0]!, new_string: after[0]! };
  // Include every replacement in the preview and digest. The count separates
  // multiple replacements from one literal replacement containing JSON text.
  return { old_string: JSON.stringify(before), new_string: JSON.stringify(after), edit_count: before.length };
}

export function createPiPermissionHandler(
  env: NodeJS.ProcessEnv = process.env,
  requestPermission: PermissionRequester = callPiPermissionIpc,
): (event: PiToolCallEvent) => Promise<PiToolCallResult> {
  return async event => {
    const tool = event?.toolName;
    if (tool !== 'read' && tool !== 'write' && tool !== 'edit' && tool !== 'bash') return { block: true, reason: UNKNOWN_TOOL };
    const operation = tool === 'read' ? 'file read' : tool === 'bash' ? 'shell command' : 'file write';
    const invalid = { block: true, reason: `HomeAgent could not verify this ${operation}.` } as const;
    const input = event.input;
    if (!isRecord(input)) return invalid;
    let action: AskPermissionAction;
    if (tool === 'bash') {
      if (typeof input.command !== 'string' || !input.command || input.command.length > 8192 || input.command.includes('\0')) return invalid;
      action = { kind: 'ask_permission', toolName: 'Bash', toolArgs: { command: input.command }, riskReason: 'Pi requested a shell command.' };
    } else {
      const filePath = input.path;
      if (typeof filePath !== 'string' || !filePath || filePath.length > 4096 || /[\0\r\n]/.test(filePath)) return invalid;
      // Pi expands these spellings, while Runner policy resolves literal paths.
      // Never approve a different path from the one the native tool would open.
      if (filePath.startsWith('@') || /^~(?:[\\/]|$)/.test(filePath) || filePath.startsWith('file://')
        || /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(filePath)
        || process.platform === 'win32' && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/i.test(filePath)) {
        return { block: true, reason: `HomeAgent requires a literal file path for this ${tool === 'read' ? 'read' : 'write'}.` };
      }
      const pathArg = { file_path: filePath };
      if (tool === 'read') action = { kind: 'ask_permission', toolName: 'Read', toolArgs: pathArg, riskReason: 'Pi requested a file read.' };
      else if (tool === 'write') {
        if (typeof input.content !== 'string') return invalid;
        action = { kind: 'ask_permission', toolName: 'Write', toolArgs: { ...pathArg, content: input.content }, riskReason: 'Pi requested a file write.' };
      } else {
        const edit = editStrings(input);
        if (!edit) return invalid;
        action = { kind: 'ask_permission', toolName: 'Edit', toolArgs: { ...pathArg, ...edit }, riskReason: 'Pi requested a file write.' };
      }
    }
    try {
      if (isAllowDecision(await requestPermission(env, action))) return undefined;
    } catch {
      // IPC and malformed responses are denials, never implicit permission.
    }
    return { block: true, reason: `HomeAgent denied or could not verify this ${operation}.` };
  };
}

/** Compatibility export retains the original unknown-tool diagnostic. */
export function createPiReadPermissionHandler(env?: NodeJS.ProcessEnv, requestPermission?: PermissionRequester) {
  const handler = createPiPermissionHandler(env, requestPermission);
  return async (event: PiToolCallEvent): Promise<PiToolCallResult> => {
    const result = await handler(event);
    return result?.reason === UNKNOWN_TOOL ? { block: true, reason: 'HomeAgent only permits the native read tool.' } : result;
  };
}

export interface PiPermissionExtensionApi {
  on(event: 'tool_call', handler: (event: PiToolCallEvent, context?: { cwd: string }) => Promise<PiToolCallResult>): void;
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
  const workingDirectory = process.cwd();
  const handleToolCall = createPiPermissionHandler(env, requestPermission);
  pi.on('tool_call', async (event, context) => {
    // Pi can resume a session in the directory from its saved header, not
    // the subprocess cwd used by Runner to resolve paths and approve Bash.
    if (context && (typeof context.cwd !== 'string' || !isAbsolute(context.cwd) || relative(workingDirectory, context.cwd))) {
      return { block: true, reason: 'HomeAgent cannot approve a Pi tool outside the bound working directory.' };
    }
    return handleToolCall(event);
  });
}

export default function piPermissionExtension(pi: PiPermissionExtensionApi): void {
  registerPiPermissionExtension(pi);
}
