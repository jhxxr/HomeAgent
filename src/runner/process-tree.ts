import { spawn, type ChildProcess, type SpawnOptionsWithoutStdio } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../../runtime/windows-process-tree.ps1', import.meta.url));

export function spawnOwnedProcess(executable: string, args: string[], options: SpawnOptionsWithoutStdio) {
  if (process.platform !== 'win32') return spawn(executable, args, { ...options, detached: true, stdio: 'pipe' });
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', helper, '-Executable', executable, '-ArgumentsBase64', Buffer.from(JSON.stringify(args)).toString('base64'), '-ParentPid', String(process.pid)], { ...options, windowsHide: true, stdio: 'pipe' });
}
/** Resolve the supervisor and Git outside the checkout. Only Git gets the requested cwd. */
export function spawnWindowsGitSession(env: NodeJS.ProcessEnv) {
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', helper, '-GitSession', '-ParentPid', String(process.pid)],
    { cwd: path.dirname(helper), env, shell: false, windowsHide: true, stdio: 'pipe' });
}
export async function stopOwnedProcess(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject); killer.once('close', code => { if (code && child.exitCode === null) reject(new Error('Windows rejected process-tree termination')); else resolve(); });
  });
}
