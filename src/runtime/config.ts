import path from 'node:path';
import type { RuntimeConfig, RuntimeLimits } from './types.js';
import { MEMORY_INDEX_MAX_LINES, MEMORY_INDEX_MAX_BYTES } from '../shared/memory-limits.js';
import { MAX_TURNS_PER_RUN, MAX_FOLLOWUP_DEPTH, MAX_RUNS_PER_HOUR, DEFERRED_APPROVAL_TTL_MS } from '../shared/runtime-limits.js';

export const defaultRuntimeLimits: RuntimeLimits = Object.freeze({
  maxTurnsPerRun: MAX_TURNS_PER_RUN,
  maxFollowupsChain: MAX_FOLLOWUP_DEPTH,
  hourlyScopeTokenCap: 250000,
  deferredApprovalTtlMs: DEFERRED_APPROVAL_TTL_MS,
  memoryIndexLines: MEMORY_INDEX_MAX_LINES,
  memoryIndexBytes: MEMORY_INDEX_MAX_BYTES,
  compactAtTokens: 68000,
  runTimeoutMs: 5 * 60 * 1000,
  maxRunsPerHour: MAX_RUNS_PER_HOUR,
  maxConcurrentRuns: 16,
  maxConcurrentRunsPerDevice: 4,
});

type Env = Record<string, string | undefined>;
function optional(env: Env, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) {
      if (/[\0\r\n]/.test(value)) throw new Error(`${name} must be a single line`);
      return value;
    }
  }
}
function number(env: Env, names: string[], fallback: number, min: number, max: number): number {
  const raw = optional(env, ...names);
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${names[0]} must be an integer between ${min} and ${max}`);
  return value;
}
function url(raw: string, label: string, allowQuery = false): string {
  let value: URL;
  try { value = new URL(raw); } catch { throw new Error(`${label} must be a valid URL`); }
  if (value.username || value.password || value.hash || (!allowQuery && value.search)) throw new Error(`${label} must not contain embedded credentials, a fragment, or unsupported query parameters`);
  if (value.protocol !== 'https:' && !(value.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(value.hostname))) throw new Error(`${label} requires HTTPS except on loopback`);
  return value.href.replace(/\/$/, '');
}

/** Secrets remain directly readable by the runtime, but are absent from object spreads and JSON API responses. */
function secret(config: RuntimeConfig, key: 'apiKey' | 'webhookSecret' | 'wecomWebhook' | 'telegramToken', value: string | undefined) {
  if (value !== undefined) Object.defineProperty(config, key, { value, enumerable: false, writable: false, configurable: false });
}

export function loadRuntimeConfig(env: Env = process.env, dbPath = './data/server.sqlite'): RuntimeConfig {
  const executionMode = optional(env, 'HOMEAGENT_EXECUTION_MODE')?.toLowerCase() ?? 'local_cli';
  if (executionMode !== 'local_cli' && executionMode !== 'legacy') throw new Error('HOMEAGENT_EXECUTION_MODE must be local_cli or legacy');
  const defaultHarness = optional(env, 'HOMEAGENT_DEFAULT_HARNESS')?.toLowerCase();
  if (defaultHarness !== undefined && !['claude', 'codex', 'pi'].includes(defaultHarness)) throw new Error('HOMEAGENT_DEFAULT_HARNESS must be claude, codex, or pi');
  const enabledRaw = optional(env, 'HOMEAGENT_RUNTIME_ENABLED')?.toLowerCase();
  if (enabledRaw !== undefined && !['true', 'false', '1', '0'].includes(enabledRaw)) throw new Error('HOMEAGENT_RUNTIME_ENABLED must be true, false, 1, or 0');
  const enabled = enabledRaw === 'true' || enabledRaw === '1';
  const provider = optional(env, 'HOMEAGENT_LLM_PROVIDER')?.toLowerCase() ?? 'disabled';
  if (!['disabled', 'anthropic', 'openai', 'cli'].includes(provider)) throw new Error('HOMEAGENT_LLM_PROVIDER must be disabled, anthropic, openai, or cli');
  const baseUrlRaw = optional(env, 'HOMEAGENT_LLM_BASE_URL');
  const baseUrl = baseUrlRaw === undefined ? undefined : url(baseUrlRaw, 'HOMEAGENT_LLM_BASE_URL');
  const apiKey = optional(env, 'HOMEAGENT_LLM_API_KEY');
  const model = optional(env, 'HOMEAGENT_LLM_MODEL') ?? '';
  const localOpenAI = provider === 'openai' && baseUrl !== undefined && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname);
  if (executionMode === 'legacy' && enabled && (provider === 'anthropic' || provider === 'openai')) {
    if (!model) throw new Error('HOMEAGENT_LLM_MODEL is required for an enabled API provider');
    if (!apiKey && !localOpenAI) throw new Error('HOMEAGENT_LLM_API_KEY is required for an enabled API provider');
  }
  const bounds: Record<keyof RuntimeLimits, [string, number, number]> = {
    maxTurnsPerRun: ['MAX_TURNS_PER_RUN', 1, MAX_TURNS_PER_RUN],
    maxFollowupsChain: ['MAX_FOLLOWUPS_CHAIN', 0, MAX_FOLLOWUP_DEPTH],
    hourlyScopeTokenCap: ['HOURLY_SCOPE_TOKEN_CAP', 1, 250000],
    deferredApprovalTtlMs: ['DEFERRED_APPROVAL_TTL_MS', 1000, DEFERRED_APPROVAL_TTL_MS],
    memoryIndexLines: ['MEMORY_INDEX_LINES', 1, MEMORY_INDEX_MAX_LINES],
    memoryIndexBytes: ['MEMORY_INDEX_BYTES', 1, MEMORY_INDEX_MAX_BYTES],
    compactAtTokens: ['COMPACT_AT_TOKENS', 1, 200000],
    runTimeoutMs: ['RUN_TIMEOUT_MS', 1000, 15 * 60 * 1000],
    maxRunsPerHour: ['MAX_RUNS_PER_HOUR', 1, MAX_RUNS_PER_HOUR],
    maxConcurrentRuns: ['MAX_CONCURRENT_RUNS', 1, 48],
    maxConcurrentRunsPerDevice: ['MAX_CONCURRENT_RUNS_PER_DEVICE', 1, 16],
  };
  const limits = { ...defaultRuntimeLimits };
  for (const key of Object.keys(bounds) as (keyof RuntimeLimits)[]) {
    const [name, min, max] = bounds[key];
    const fallback = limits[key] ?? defaultRuntimeLimits[key] ?? 12;
    limits[key] = number(env, [`HOMEAGENT_${name}`, `HOMEAGENT_RUNTIME_${name}`], fallback, min, max);
  }
  const webhookSecret = optional(env, 'HOMEAGENT_WEBHOOK_SECRET');
  if (webhookSecret !== undefined && webhookSecret.length < 32) throw new Error('HOMEAGENT_WEBHOOK_SECRET must contain at least 32 characters');
  const wecomRaw = optional(env, 'HOMEAGENT_WECOM_WEBHOOK');
  const wecomWebhook = wecomRaw === undefined ? undefined : url(wecomRaw, 'HOMEAGENT_WECOM_WEBHOOK', true);
  const telegramToken = optional(env, 'HOMEAGENT_TELEGRAM_TOKEN', 'HOMEAGENT_TELEGRAM_BOT_TOKEN');
  const telegramChatId = optional(env, 'HOMEAGENT_TELEGRAM_CHAT_ID');
  if ((telegramToken === undefined) !== (telegramChatId === undefined)) throw new Error('HOMEAGENT_TELEGRAM_TOKEN and HOMEAGENT_TELEGRAM_CHAT_ID must both be configured');
  if (telegramToken && !/^\d+:[A-Za-z0-9_-]+$/.test(telegramToken)) throw new Error('HOMEAGENT_TELEGRAM_TOKEN is invalid');
  const memoryDir = optional(env, 'HOMEAGENT_MEMORY_DIR') ?? path.join(path.dirname(dbPath), 'memory');
  const safeTestAliases = optional(env, 'HOMEAGENT_SAFE_TEST_ALIASES')?.split(',').map(value => value.trim()).filter(Boolean);
  if (safeTestAliases && (safeTestAliases.length > 32 || safeTestAliases.some(value => !/^[A-Za-z0-9_-]{1,64}$/.test(value)))) throw new Error('HOMEAGENT_SAFE_TEST_ALIASES must contain at most 32 configured alias names');
  const config: RuntimeConfig = {
    enabled, provider: provider as RuntimeConfig['provider'], model, memoryDir: path.resolve(memoryDir), limits,
    executionMode: executionMode as RuntimeConfig['executionMode'],
    ...(defaultHarness ? { defaultHarness: defaultHarness as NonNullable<RuntimeConfig['defaultHarness']> } : {}),
    dreamingHour: number(env, ['HOMEAGENT_DREAMING_HOUR'], 3, 0, 23),
    ...(safeTestAliases ? { safeTestAliases: [...new Set(safeTestAliases)] } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(telegramChatId ? { telegramChatId } : {}),
    ...(optional(env, 'HOMEAGENT_CLI_EXECUTABLE', 'HOMEAGENT_LLM_CLI_EXECUTABLE') ? { cliExecutable: optional(env, 'HOMEAGENT_CLI_EXECUTABLE', 'HOMEAGENT_LLM_CLI_EXECUTABLE') } : {}),
  };
  secret(config, 'apiKey', apiKey); secret(config, 'webhookSecret', webhookSecret);
  secret(config, 'wecomWebhook', wecomWebhook); secret(config, 'telegramToken', telegramToken);
  return config;
}
