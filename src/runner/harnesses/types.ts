import type { InstalledHarnessInfo } from '../../shared/protocol-v2.js';
import type { AdapterFailure } from '../../shared/workspace-failure.js';

export type { HarnessKind, InstalledHarnessInfo } from '../../shared/protocol-v2.js';
export type ApprovalDecision = 'allow' | 'deny' | 'defer';

/** Local diagnostic snapshots, not billing records. A later snapshot replaces the earlier one. */
export interface HarnessUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  estimatedUsd?: number;
}

export interface HarnessTurnOptions {
  harnessInfo: InstalledHarnessInfo;
  worktreePath: string;
  bridgeScriptPath: string;
  /** Complete Node arguments for the bridge, including loaders in source mode. */
  bridgeArgs?: string[];
  ipcPath: string;
  ipcToken: string;
  eventId: string;
  sessionId: string;
  scopeKey: string;
  vendorSessionId?: string;
  prompt: string;
  maxTurns: number;
  readOnly?: boolean;
  /** Local runner opt-in only; never sourced from a Server request or a work proposal. */
  claudeSafeUserSettings?: boolean;
  /** Set only by Runner admission for an explicitly authorized native full-access turn. */
  nativeFullAccess?: boolean;
  model?: string;
  thinking?: string;
  /** Exact device-policy exclusions carried only to the local CLI launch. */
  deniedNames?: string[];
  signal?: AbortSignal;
  onInitSession: (vendorSessionId: string) => void;
  onProgress: (summary: string) => void;
  onModel?: (model: string) => void;
  onUsage?: (usage: HarnessUsage) => void;
  onFailureCategory?: (category: AdapterFailure) => void;
  onApprovalGate: (toolName: string, args: Record<string, unknown>) => Promise<ApprovalDecision>;
  wasDeferredRef: { deferred: boolean };
  /** Independent safety deadline, also useful to callers without an AbortSignal. */
  timeoutMs?: number;
  rpcTimeoutMs?: number;
  shutdownGraceMs?: number;
}

export interface HarnessTurnResult {
  vendorSessionId: string;
  finalText: string;
  deferred: boolean;
  model?: string;
}

export interface SpawnSpec { command: string; prefixArgs: string[] }

export const MAX_FINAL_BYTES = 65536;
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const BRIDGE_TOOL_NAMES = ['ha_set_followup', 'ha_delegate_peer', 'ha_send_outbox'] as const;

export function boundedText(text: string, bytes = MAX_FINAL_BYTES): string {
  const data = Buffer.from(text);
  if (data.length <= bytes) return text;
  // Buffer decoding an incomplete UTF-8 character would add a replacement character.
  let end = bytes;
  while (end > 0 && (data[end]! & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString('utf8');
}

/** Parse a leading JSON object without consuming any appended transcript. */
export function leadingJsonObject(text: string): unknown | undefined {
  const start = text.search(/\S/);
  if (text[start] !== '{') return undefined;
  let depth = 0, inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}

export function harnessModel(value: unknown): string | undefined {
  let candidate: unknown = value, provider: unknown;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const fields = value as Record<string, unknown>;
    candidate = fields.id ?? fields.model ?? fields.modelId ?? fields.model_id;
    provider = fields.provider ?? fields.providerName ?? fields.provider_name;
  }
  if (typeof candidate !== 'string') return undefined;
  let model = candidate.trim();
  if (!model || Buffer.byteLength(model) > 256 || /[\0\r\n]/.test(model)) return undefined;
  if (typeof provider === 'string' && provider.trim() && !model.includes('/')) {
    const name = provider.trim();
    if (Buffer.byteLength(name) <= 64 && !/[\0\r\n]/.test(name)) model = `${name}/${model}`;
  }
  return Buffer.byteLength(model) <= 256 ? model : undefined;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid harness protocol object');
  return value as Record<string, unknown>;
}

export function sessionId(value: unknown): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096 || /[\0\r\n]/.test(value)) {
    throw new Error('Harness did not return a valid resumable session ID');
  }
  return value;
}

export function validateTurn(options: HarnessTurnOptions, kind: InstalledHarnessInfo['kind']): void {
  options.signal?.throwIfAborted();
  if (options.harnessInfo.kind !== kind) throw new Error('Harness kind does not match adapter');
  if (options.nativeFullAccess !== undefined && typeof options.nativeFullAccess !== 'boolean') throw new Error('Invalid harness native full-access flag');
  if (options.nativeFullAccess === true && options.readOnly) throw new Error('Native full access cannot be combined with read-only mode');
  if (!Number.isInteger(options.maxTurns) || options.maxTurns < 1 || options.maxTurns > 20) throw new Error('Invalid harness turn limit');
  if (typeof options.prompt !== 'string' || !options.prompt || Buffer.byteLength(options.prompt) > 131072) throw new Error('Invalid harness prompt');
  if (options.vendorSessionId !== undefined) sessionId(options.vendorSessionId);
  if (options.model !== undefined && (typeof options.model !== 'string' || !options.model || options.model.length > 128 || /[\p{Cc}\u2028\u2029]/u.test(options.model))) {
    throw new Error('Invalid harness model');
  }
  if (options.thinking !== undefined && !thinkingLevels.some(level => level === options.thinking)) throw new Error('Invalid harness thinking level');
  if (options.bridgeArgs !== undefined && (!Array.isArray(options.bridgeArgs) || options.bridgeArgs.length === 0 || options.bridgeArgs.length > 32
    || options.bridgeArgs.some(value => typeof value !== 'string' || !value || Buffer.byteLength(value) > 16384 || /[\0\r\n]/.test(value)))) throw new Error('Invalid harness bridge arguments');
  for (const value of [options.worktreePath, options.bridgeScriptPath, options.ipcPath, options.ipcToken, options.eventId, options.sessionId, options.scopeKey]) {
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) throw new Error('Invalid harness execution context');
  }
  for (const [value, maximum] of [[options.timeoutMs, 3600000], [options.rpcTimeoutMs, 3600000], [options.shutdownGraceMs, 10000]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > maximum)) throw new Error('Invalid harness deadline');
  }
}

export function harnessEnvironment(options: HarnessTurnOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HA_RUNNER_IPC_PATH: options.ipcPath,
    HA_RUNNER_IPC_TOKEN: options.ipcToken,
    HA_EVENT_ID: options.eventId,
    HA_SESSION_ID: options.sessionId,
    HA_SCOPE_KEY: options.scopeKey,
  };
}
