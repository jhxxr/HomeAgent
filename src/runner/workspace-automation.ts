import path from 'node:path';
import { withinPlannedWrites } from '../shared/workspace-git.js';
import type { RunExecute } from '../shared/protocol-v2.js';
import type { Policy } from './policy.js';
import type { ProjectConfig } from './config.js';

/** Only recognized single-file write/edit payloads expose every mutation target. */
function mutationTarget(toolName: string, args: Record<string, unknown>): string | undefined {
  if (!/^(?:write|edit|write_file|edit_file|functions\.write|functions\.edit)$/i.test(toolName)) return;
  const targets = [args.path, args.file_path].filter(value => value !== undefined);
  if (targets.length !== 1 || typeof targets[0] !== 'string' || !targets[0]) return;
  const allowed = /write/i.test(toolName) ? ['path', 'file_path', 'content'] : ['path', 'file_path', 'edits', 'oldText', 'newText', 'old_string', 'new_string', 'replace_all'];
  if (Object.keys(args).some(key => !allowed.includes(key))) return;
  if (/write/i.test(toolName)) {
    if (typeof args.content !== 'string') return;
  } else if (Array.isArray(args.edits)) {
    if (!args.edits.length || !args.edits.every(edit => edit && typeof edit === 'object' && !Array.isArray(edit)
      && Object.keys(edit).every(key => ['oldText', 'newText', 'old_string', 'new_string', 'replace_all'].includes(key))
      && (typeof edit.oldText === 'string' && typeof edit.newText === 'string' || typeof edit.old_string === 'string' && typeof edit.new_string === 'string'))) return;
  } else if (!(typeof args.old_string === 'string' && typeof args.new_string === 'string'
    || typeof args.oldText === 'string' && typeof args.newText === 'string')) return;
  return targets[0];
}

/** Saved work policy covers bounded edits and exact, server-filtered safe check aliases. */
export async function allowWorkspaceAutomation(options: {
  frame: RunExecute; toolName: string; args: Record<string, unknown>; paths: string[]; policy: Policy; project: ProjectConfig; authorize: () => unknown;
}): Promise<boolean> {
  const { frame, toolName, args, paths, policy, project, authorize } = options, work = frame.work;
  if (!work?.automation || !frame.useIsolatedWorktree || frame.sessionId !== work.ownerSessionId || (frame.access ?? 'worktree') !== 'worktree'
    || frame.readOnly || frame.maintenance || frame.principal.assist || project.readOnly) return false;
  authorize(); policy.check(project);
  if (work.automation.allowFileWrites && frame.principal.scopes.includes('write')) {
    const target = mutationTarget(toolName, args);
    if (target && paths.length === 1 && paths[0] === target) {
      const relative = path.relative(project.root, path.resolve(project.root, target));
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
        || !withinPlannedWrites(relative.split(path.sep).join('/'), work.writePaths)
        || relative.split(path.sep).some(part => ['.git', '.homeagent'].includes(part.toLowerCase()))) return false;
      await policy.resolve(project, target, true);
      authorize(); policy.check(project); return true;
    }
  }
  if (work.automation.allowDeclaredChecks && frame.principal.scopes.includes('execute') && toolName === 'run_command'
    && typeof args.executable === 'string' && Array.isArray(args.args) && args.args.every(item => typeof item === 'string' && !item.includes('\0'))
    && Object.keys(args).every(key => ['executable', 'args', 'cwd'].includes(key))
    && args.cwd === project.root && Object.hasOwn(project.commandAliases, args.executable)
    && work.declaredChecks.some(item => item.executable === args.executable && JSON.stringify(item.args) === JSON.stringify(args.args))) {
    const alias = project.commandAliases[args.executable]!;
    if (alias.executable.includes('\0') || alias.args.some(arg => arg.includes('\0')) || process.platform === 'win32' && /\.(cmd|bat)$/i.test(alias.executable)) return false;
    await policy.resolve(project, project.root);
    authorize(); policy.check(project); return true;
  }
  return false;
}
