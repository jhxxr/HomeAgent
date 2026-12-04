import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ScopeBinding, ToolCall } from './types.js';

export interface ToolRisk { decision: 'allow' | 'defer' | 'deny'; reason: string }
const allow = (reason: string): ToolRisk => ({ decision: 'allow', reason });
const defer = (reason: string): ToolRisk => ({ decision: 'defer', reason });
const deny = (reason: string): ToolRisk => ({ decision: 'deny', reason });
const sha256 = /^[a-f0-9]{64}$/i;
const readonly = new Set([
  'get_project_context', 'read_file', 'read_files', 'list_directory', 'search_files', 'get_file_info',
  'get_edit_transactions', 'git_status', 'git_diff', 'git_log', 'git_branches', 'list_processes',
  'wait_process', 'tail_process_output', 'read_process_output', 'list_shells', 'lsp_document_symbols',
  'lsp_workspace_symbols', 'lsp_definition', 'lsp_references', 'lsp_hover',
]);
const orchestration = new Set(['set_followup', 'memory_read', 'memory_write', 'send_outbox']);
const execution = new Set(['run_command', 'start_process', 'start_shell', 'run_shell', 'stop_shell', 'stop_process', 'write_process_input', 'lsp_diagnostics']);
const writes = new Set(['write_file', 'edit_block', 'edit_files', 'apply_unified_diff', 'move_file', 'create_directory', 'recover_edit_transaction', 'save_project_note']);
const gitWrites = new Set(['git_add', 'git_commit', 'git_commit_paths', 'git_switch_branch', 'git_fetch', 'git_pull', 'git_push']);
const pathKeys = new Set(['path', 'paths', 'source', 'destination', 'cwd', 'repository']);

/** A lexical guard only. Runner realpath/symlink checks remain mandatory. */
export function isScopeRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || /[\r\n]/.test(value) || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  if (value.includes(':') || value.includes('%')) return false;
  return value.replace(/\\/g, '/').split('/').every(part => part !== '..' &&
    !/[. ]$/.test(part === '.' ? '' : part) &&
    !/^(?:\.git|\.homeagent|node_modules)(?:\.|$)/i.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function unsafePaths(value: unknown, key = '', depth = 0): boolean {
  if (depth > 12) return true;
  if (key === 'expectedSha256' && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value).some(item => !isScopeRelativePath(item));
  }
  if (typeof value === 'string') return pathKeys.has(key) && !isScopeRelativePath(value);
  if (Array.isArray(value)) return value.some(item => unsafePaths(item, key === 'paths' ? 'path' : key, depth + 1));
  if (value && typeof value === 'object') return Object.entries(value).some(([name, item]) => unsafePaths(item, name, depth + 1));
  return false;
}

/** Deterministic, fail-closed policy. Model-provided flags never constitute execution authorization. */
export function evaluateToolRisk(toolName: string, args: Record<string, unknown>, scope: ScopeBinding): ToolRisk {
  if (!scope.enabled) return deny('This scope is disabled.');
  if ((args.deviceId !== undefined && args.deviceId !== scope.deviceId) ||
      (args.projectId !== undefined && args.projectId !== scope.projectId) ||
      (args.scopeKey !== undefined && args.scopeKey !== scope.scopeKey)) return deny('Tool target does not match the bound scope.');
  if (unsafePaths(args)) return deny('Path escapes or addresses protected project metadata.');
  if (orchestration.has(toolName)) return allow('Server-owned orchestration with separately validated arguments.');
  if (readonly.has(toolName)) return allow('Read-only structured Runner operation within the bound scope.');
  if (toolName.startsWith('git_')) {
    if (!gitWrites.has(toolName)) return deny('Unknown Git operation has no autonomous authorization rule.');
    if (!scope.allowGit) return deny('Git mutation is disabled for this scope.');
    return defer(toolName === 'git_switch_branch' && /^(?:main|master)$/i.test(String(args.branch))
      ? 'Switching the main branch requires explicit approval and a fresh HEAD snapshot.'
      : 'Git writes and network operations require approval against the exact HEAD and file snapshots.');
  }
  if (execution.has(toolName)) {
    if (!scope.allowExecution) return deny('Process and shell execution is disabled for this scope.');
    // An executable named "test", an alias, or args.isolated/worktree=true does not prove isolation.
    // The current binding contains no administrator-issued command/worktree attestation.
    return defer('Executing commands, shells, services or process input requires approval; executable names and model claims do not prove an isolated safe test.');
  }
  if (writes.has(toolName)) {
    if (!scope.allowWrites) return deny('File writes are disabled for this scope.');
    if (toolName === 'edit_files') {
      const changes = args.changes;
      if (!Array.isArray(changes) || changes.length === 0) return deny('An explicit nonempty file-change list is required.');
      if (changes.every(change => change && typeof change === 'object' &&
        ['replace', 'edit'].includes(String(change.operation)) && typeof change.path === 'string' &&
        typeof change.expectedSha256 === 'string' && sha256.test(change.expectedSha256))) {
        return allow('Every edit is explicitly scoped and SHA-256 fenced; Runner verifies the snapshots.');
      }
      return defer('Creation, deletion or unfenced file changes require approval.');
    }
    if ((toolName === 'write_file' || toolName === 'edit_block') && typeof args.expectedSha256 === 'string' && sha256.test(args.expectedSha256)) {
      return allow('The explicit file edit is SHA-256 fenced; Runner verifies its snapshot.');
    }
    if (toolName === 'apply_unified_diff') {
      const hashes = args.expectedSha256;
      const diff = typeof args.diff === 'string' ? args.diff : '';
      const affected = [...diff.matchAll(/^(?:---|\+\+\+) ([^\t\r\n]+)(?:\t[^\r\n]*)?$/gm)].map(match => match[1]!.replace(/^[ab]\//, ''));
      if (hashes && typeof hashes === 'object' && !Array.isArray(hashes) && affected.length > 0 &&
        affected.every(filename => filename !== '/dev/null' && isScopeRelativePath(filename) &&
          typeof (hashes as Record<string, unknown>)[filename] === 'string' && sha256.test(String((hashes as Record<string, unknown>)[filename])))) {
        return allow('Every diff path has an expected SHA-256; Runner performs final diff and snapshot checks.');
      }
    }
    return defer('This mutation requires approval and a current file-state preview.');
  }
  return deny('Unknown autonomous tool; no deterministic authorization rule exists.');
}

/** Stable serialization used for immutable approval snapshots, never for interpreting commands. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export function buildToolPreview(scope: ScopeBinding, call: ToolCall, reason: string): Record<string, unknown> {
  const fingerprints: Record<string, unknown> = {};
  for (const key of ['expectedHead', 'expectedSha256', 'changes', 'files']) if (call.args[key] !== undefined) fingerprints[key] = call.args[key];
  const command = call.args.command ?? (call.args.executable ? { executable: call.args.executable, args: call.args.args ?? [], cwd: call.args.cwd ?? '.' } : null);
  return {
    tool: call.name, toolUseId: call.id, deviceId: scope.deviceId, projectId: scope.projectId, reason,
    command, arguments: structuredClone(call.args), expectedFingerprints: structuredClone(fingerprints),
    callSha256: createHash('sha256').update(stableJson(call)).digest('hex'),
    scopeSnapshot: { deviceId: scope.deviceId, projectId: scope.projectId, enabled: scope.enabled,
      allowWrites: scope.allowWrites, allowExecution: scope.allowExecution, allowGit: scope.allowGit, worktreeOnly: scope.worktreeOnly, updatedAt: scope.updatedAt },
  };
}
