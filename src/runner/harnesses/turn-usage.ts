import type { HarnessTurnOptions, HarnessUsage } from './types.js';

const validCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const validAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Count cached input once. Claude/Pi report it separately; Codex includes it. */
export function usageSnapshot(engine: 'claude' | 'codex' | 'pi', raw: unknown, cost?: unknown): HarnessUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const usage = raw as Record<string, unknown>;
  const input = engine === 'claude' ? usage.input_tokens : engine === 'codex' ? usage.inputTokens : usage.input;
  const output = engine === 'claude' ? usage.output_tokens : engine === 'codex' ? usage.outputTokens : usage.output;
  const read = engine === 'claude' ? usage.cache_read_input_tokens : engine === 'codex' ? usage.cachedInputTokens : usage.cacheRead;
  const write = engine === 'claude' ? usage.cache_creation_input_tokens : engine === 'pi' ? usage.cacheWrite : undefined;
  if (!validCount(input) || !validCount(output) || read !== undefined && !validCount(read) || write !== undefined && !validCount(write)) return;
  if (engine === 'codex' && (read ?? 0) > input) return;
  const inputTokens = engine === 'codex' ? input : input + (read ?? 0) + (write ?? 0);
  if (!validCount(inputTokens + output)) return;
  return {
    inputTokens, outputTokens: output,
    ...(read !== undefined ? { cacheReadTokens: read } : {}),
    ...(write !== undefined ? { cacheWriteTokens: write } : {}),
    ...(validAmount(cost) ? { estimatedUsd: cost } : {}),
  };
}

/** Only a fixed category may escape the adapter, never provider text, URLs or identifiers. */
export function failureCategory(...parts: unknown[]): Parameters<NonNullable<HarnessTurnOptions['onFailureCategory']>>[0] {
  const text = parts.filter(item => typeof item === 'string' || typeof item === 'number' && Number.isInteger(item)).join(' ').slice(0, 4096);
  if (/error_max_turns|turn limit/i.test(text)) return 'turn_limit';
  if (/unauthori[sz]ed|not logged in|authentication|invalid.api.key|sign in|login required|token.expired|(?:^|\D)401\b/i.test(text)) return 'authentication';
  if (/rate.limit|quota|usage.limit|credit.balance|insufficient.funds|(?:^|\D)429\b/i.test(text)) return 'quota';
  if (/model.not.found|unsupported.model|model.{0,48}(?:not available|does not exist|not supported)/i.test(text)) return 'model_unavailable';
  if (/network|fetch failed|timed? ?out|connection|econn|enotfound|eai_again|certificate|failed to connect/i.test(text)) return 'network';
  return 'provider_error';
}
