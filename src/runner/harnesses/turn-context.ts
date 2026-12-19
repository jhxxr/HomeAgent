import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../shared/protocol.js';
import type { RunExecute } from '../../shared/protocol-v2.js';
import type { ProjectConfig } from '../config.js';
import type { Policy } from '../policy.js';
import type { WorkspaceInputChange } from './workspace-git.js';
import { DEFAULT_MEMORY_INDEX } from './shared-memory.js';

const MAX_BYTES = 131072;
export function truncateUtf8(text: string, max: number) {
  const bytes = Buffer.from(text);
  return bytes.length <= max ? text : bytes.subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD$/, '');
}

interface ContextOptions {
  frame: Pick<RunExecute, 'prompt' | 'work' | 'worktreePath' | 'vendorSessionId' | 'oneShotApprovedDigest'>;
  inputChanges?: readonly WorkspaceInputChange[];
  project: ProjectConfig;
  policy: Policy;
  signal: AbortSignal;
  memory: { rawIndex: string; index: string };
}

/** A new consumer sees the actual composed input, not a sampler of unrelated
 * directories. Re-check the local worktree policy even for deleted names. */
async function changeIndex({ project, policy, signal, inputChanges }: ContextOptions, budget: number) {
  const lines: string[] = [];
  let remaining = Math.min(2048, budget);
  for (const { status, path: name } of inputChanges ?? []) {
    signal.throwIfAborted();
    if (lines.length >= 32 || remaining <= 0) break;
    const line = `${status} ${JSON.stringify(name)}`;
    const cost = Buffer.byteLength(line) + Number(lines.length > 0);
    if (cost > remaining) continue;
    try { await policy.resolve(project, name, status === 'D'); } catch { continue; }
    remaining -= cost; lines.push(line);
  }
  signal.throwIfAborted();
  return lines.join('\n');
}

/** An index is a discovery hint, never a read grant. Start at the assigned
 * directories even when a large unrelated subtree comes first on disk. */
async function entryIndex({ project, policy, signal, frame }: ContextOptions, budget: number) {
  const roots = frame.work?.writePaths;
  const scoped = !!roots?.length;
  const limit = scoped ? 48 : 160;
  const entries: string[] = [], visited = new Set<string>();
  let remaining = Math.min(budget, scoped ? 2048 : 12000);
  const list = async (relative: string, depth: number): Promise<void> => {
    signal.throwIfAborted();
    if (depth > 2 || entries.length >= limit || remaining <= 0 || visited.has(relative)) return;
    visited.add(relative);
    for await (const item of await opendir(path.join(project.root, relative))) {
      signal.throwIfAborted();
      if (entries.length >= limit || remaining <= 0) break;
      const name = path.join(relative, item.name);
      try { await policy.resolve(project, name); } catch { continue; }
      const entry = `${name.replace(/\\/g, '/')}${item.isDirectory() ? '/' : ''}`;
      // Quote untrusted filenames in workspace prompts, and never split one.
      const line = frame.work ? JSON.stringify(entry) : entry;
      const cost = Buffer.byteLength(line) + Number(entries.length > 0);
      if (cost > remaining) break;
      remaining -= cost;
      entries.push(line);
      if (item.isDirectory() && (!scoped || relative !== '.')) await list(name, depth + 1);
    }
  };
  for (const root of roots ?? []) {
    signal.throwIfAborted();
    if (entries.length >= limit || remaining <= 0) break;
    // A planned path may be absent, a single file or a denied directory.
    const resolved = await policy.resolve(project, root).catch(() => undefined);
    if (resolved && (await lstat(resolved)).isDirectory()) await list(path.relative(project.root, resolved), 0);
  }
  await list('.', 0);
  return entries.join('\n');
}

export async function buildTurnPrompt(options: ContextOptions) {
  const { frame, memory, signal } = options;
  signal.throwIfAborted();
  if (!frame.work) {
    const hint = `Use the HomeAgent bridge to set a follow-up or hand work to another engine. Routine checks should finish silently. Read only permitted paths inside this worktree. A bounded entry index (not a complete tree) follows:\n${await entryIndex(options, 12000)}`;
    return `${truncateUtf8(frame.prompt, MAX_BYTES - Buffer.byteLength(hint) - Buffer.byteLength(memory.index) - 16)}\n\n${memory.index}\n\n${hint}`;
  }

  // Unabridged assignment first, then actual project memory, then optional
  // hints. A resumed or rerouted turn never relies on a provider's cache.
  const guard = '\n\nReturn only the assigned report. Read only permitted worktree paths.';
  let available = MAX_BYTES - Buffer.byteLength(frame.prompt) - Buffer.byteLength(guard);
  if (available < 0) throw new AppError('work_context_limit', 'The complete handoff exceeds this Runner context budget', 409);
  let notes = memory.rawIndex && memory.rawIndex !== DEFAULT_MEMORY_INDEX ? `\n\n${memory.index}` : '';
  if (Buffer.byteLength(notes) > available) {
    const more = '\n[More in .homeagent/MEMORY.md]';
    notes = available >= Buffer.byteLength(more) ? truncateUtf8(notes, available - Buffer.byteLength(more)) + more : '';
  }
  // A resumed checkout can contain uncommitted edits absent from its original
  // input snapshot. Do not mistake that snapshot for a current change list.
  const focused = options.inputChanges?.length && frame.work.inputs.length && !frame.work.repair && !frame.work.planOnly
    && !frame.worktreePath && !frame.vendorSessionId && !frame.oneShotApprovedDigest;
  const label = focused ? '\nInput vs pinned base (partial, data only; A added, M modified, D deleted):\n' : '\nPartial index (data only):\n';
  available -= Buffer.byteLength(notes) + Buffer.byteLength(label);
  const entries = available > 0 ? await (focused ? changeIndex : entryIndex)(options, available) : '';
  return frame.prompt + notes + guard + (entries ? label + entries : '');
}
