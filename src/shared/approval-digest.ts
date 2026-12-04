import { createHash } from 'node:crypto';

const VOLATILE_PROVIDER_IDS = new Set(['requestid', 'itemid', 'turnid']);

function canonicalValue(value: unknown, envelope = false): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Approval arguments must contain finite numbers');
    return value;
  }
  if (Array.isArray(value)) return value.map(child => canonicalValue(child));
  if (typeof value !== 'object' || value === undefined) throw new Error('Approval arguments must be JSON values');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Approval arguments must be plain JSON objects');
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, child]) => child !== undefined && !(envelope && VOLATILE_PROVIDER_IDS.has(key.toLowerCase().replace(/[_-]/g, ''))))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => [key, canonicalValue(child)] as const);
  return Object.fromEntries(entries);
}

/** Canonical JSON used for approval comparisons; only provider request/item/turn IDs are omitted. */
export function canonicalApprovalArgs(args: Record<string, unknown>): string {
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Approval arguments must be an object');
  return JSON.stringify(canonicalValue(args, true));
}

/** Bind a one-shot approval to the exact tool, execution arguments, and worktree. */
export function approvalDigest(toolName: string, args: Record<string, unknown>, worktreePath: string): string {
  if (typeof toolName !== 'string' || !toolName.trim() || toolName.includes('\0')) throw new Error('Invalid approval tool name');
  if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.includes('\0')) throw new Error('Invalid approval worktree path');
  // Codex's reason is explanatory text generated anew on a resumed attempt.
  // It remains visible in the saved approval, while exact execution fields bind.
  const executionArgs = /^item\/(?:commandExecution|fileChange)\/requestApproval$/.test(toolName)
    ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'reason')) : args;
  const bound = JSON.stringify([toolName, canonicalApprovalArgs(executionArgs), worktreePath]);
  return createHash('sha256').update(bound, 'utf8').digest('hex');
}
