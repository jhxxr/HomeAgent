import { createHash, randomBytes } from 'node:crypto';
import { mkdir, lstat, open, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { spawnOwnedProcess, stopOwnedProcess } from '../process-tree.js';
import { localGitArgs, localGitEnvironment, localGitCheckoutOverrides } from './local-git.js';

const REGISTRY_VERSION = 1;
const COMMAND_TIMEOUT_MS = 20_000;
const LOCK_TIMEOUT_MS = 15_000;
const MAX_GIT_OUTPUT_BYTES = 512 * 1024;
const MAX_REGISTRY_BYTES = 16 * 1024;
const commitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'Expected a full lowercase commit OID');

const registrySchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  sessionId: z.string().uuid(),
  projectRoot: z.string().min(1).max(8192),
  worktreePath: z.string().min(1).max(8192),
  branchName: z.string().min(1).max(256),
  baseCommit: commitOidSchema.optional(),
  createdAt: z.number().int().positive(),
}).strict();
type WorktreeRegistration = z.infer<typeof registrySchema>;

export interface PrepareWorktreeOptions {
  projectRoot: string;
  stateDir: string;
  sessionId: string;
  isolated: boolean;
  resumePath?: string;
  branchName?: string;
  /** Immutable initial commit. Never resolve a caller-supplied revision expression. */
  baseCommit?: string;
  signal?: AbortSignal;
}
export interface PreparedWorktree { worktreePath: string; branchName: string }

function abortError(signal?: AbortSignal) { return signal?.reason instanceof Error ? signal.reason : new Error('Worktree operation aborted'); }
function delay(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(abortError(signal)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runGit(cwd: string, args: string[], signal?: AbortSignal, timeoutMs = COMMAND_TIMEOUT_MS) {
  if (signal?.aborted) throw abortError(signal);
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), failure: Error | undefined, terminating = false;
    const child = spawnOwnedProcess('git', localGitArgs(args), {
      cwd, shell: false, windowsHide: true, env: localGitEnvironment(),
    });
    const stop = (reason: Error) => {
      if (terminating) return;
      terminating = true;
      failure = reason;
      void stopOwnedProcess(child).catch(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    };
    const timer = setTimeout(() => stop(new Error(`git ${args[0] ?? 'command'} timed out`)), timeoutMs);
    const onAbort = () => stop(abortError(signal));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.byteLength + chunk.byteLength > MAX_GIT_OUTPUT_BYTES) { stop(new Error('Git command output exceeds limit')); return; }
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.byteLength < 64 * 1024) stderr = Buffer.concat([stderr, chunk.subarray(0, 64 * 1024 - stderr.byteLength)]);
    });
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) { reject(failure); return; }
      resolve({ stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), code: code ?? -1 });
    });
    if (signal?.aborted) onAbort();
  });
}

async function requireGit(cwd: string, args: string[], signal?: AbortSignal) {
  const result = await runGit(cwd, args, signal);
  if (result.code !== 0) throw new Error(`Git ${args[0] ?? 'command'} failed${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`);
  return result.stdout.trim();
}

async function canonicalProjectRoot(projectRoot: string, signal?: AbortSignal) {
  const requested = path.resolve(projectRoot);
  const root = await ensureRealDirectory(requested, false);
  await validateGitMarker(root);
  const reported = await requireGit(root, ['rev-parse', '--show-toplevel'], signal);
  if (path.resolve(reported) !== root) throw new Error('Project root does not match the Git repository root');
  return root;
}

function stateRegistryPaths(stateRoot: string, sessionId: string) {
  const key = createHash('sha256').update(sessionId).digest('hex');
  const registryDir = path.join(stateRoot, 'homeagent-worktrees');
  return {
    registryDir,
    worktreesDir: path.join(stateRoot, 'worktrees'),
    registryPath: path.join(registryDir, `${key}.json`),
    lockPath: path.join(registryDir, `${key}.lock`),
    worktreePath: path.join(stateRoot, 'worktrees', key),
  };
}

async function ensureRealDirectory(directory: string, create = true) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const component of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(current).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
      stat = await lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing symbolic-link or non-directory path: ${current}`);
  }
  return realpath(absolute);
}

async function validateGitMarker(root: string) {
  const stat = await lstat(path.join(root, '.git'));
  if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory() || stat.isFile() && stat.nlink !== 1) {
    throw new Error('Worktree Git directory marker is unsafe');
  }
}

async function acquireSessionLock(lockPath: string, signal?: AbortSignal) {
  const owner = randomBytes(16).toString('hex');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    if (signal?.aborted) throw abortError(signal);
    try {
      await mkdir(lockPath);
      try { await writeFile(path.join(lockPath, 'owner'), owner, { flag: 'wx', mode: 0o600 }); }
      catch (error) { await rmdir(lockPath).catch(() => {}); throw error; }
      return async () => {
        try {
          const stat = await lstat(lockPath);
          if (!stat.isDirectory() || stat.isSymbolicLink()) return;
          const ownerFile = path.join(lockPath, 'owner');
          if (await readFile(ownerFile, 'utf8') !== owner) return;
          await unlink(ownerFile);
          await rmdir(lockPath);
        } catch { /* The lock is released only when its unique owner marker still matches. */ }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      const lockStat = await lstat(lockPath).catch(() => undefined);
      if (lockStat?.isSymbolicLink() || (lockStat && !lockStat.isDirectory())) throw new Error('Worktree lock path is unsafe');
      if (Date.now() >= deadline) throw new Error('Timed out waiting for this session worktree lock');
      await delay(40, signal);
    }
  }
}

async function readRegistration(registryPath: string): Promise<WorktreeRegistration | undefined> {
  let stat;
  try { stat = await lstat(registryPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_REGISTRY_BYTES) throw new Error('Worktree registration file is unsafe');
  return registrySchema.parse(JSON.parse(await readFile(registryPath, 'utf8')));
}

async function writeRegistration(registryPath: string, registration: WorktreeRegistration) {
  const directory = path.dirname(registryPath);
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Worktree registry directory is unsafe');
  const temporary = `${registryPath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(registration)); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, registryPath);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function inside(parent: string, candidate: string) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function listWorktrees(projectRoot: string, signal?: AbortSignal) {
  const output = await requireGit(projectRoot, ['worktree', 'list', '--porcelain', '-z'], signal);
  const entries: Array<{ path: string; branch?: string }> = [];
  for (const block of output.split('\0\0')) {
    const fields = block.split('\0');
    const worktree = fields.find(field => field.startsWith('worktree '))?.slice('worktree '.length);
    if (!worktree) continue;
    const branch = fields.find(field => field.startsWith('branch '))?.slice('branch '.length);
    entries.push({ path: path.resolve(worktree), branch });
  }
  return entries;
}

async function validateRegisteredWorktree(
  registration: WorktreeRegistration,
  projectRoot: string,
  stateRoot: string,
  sessionId: string,
  pathToValidate: string,
  signal?: AbortSignal,
): Promise<PreparedWorktree> {
  if (registration.version !== REGISTRY_VERSION || registration.sessionId !== sessionId || registration.projectRoot !== projectRoot) {
    throw new Error('Registered worktree does not belong to this project and session');
  }
  const requested = path.resolve(pathToValidate);
  const requestedStat = await lstat(requested);
  if (!requestedStat.isDirectory() || requestedStat.isSymbolicLink()) throw new Error('Resume path must be a real registered worktree directory');
  const canonical = await ensureRealDirectory(requested, false);
  const registeredPath = stateRegistryPaths(stateRoot, sessionId).worktreePath;
  if (path.relative(registeredPath, registration.worktreePath) !== '') throw new Error('Registered worktree path does not match this session');
  const expected = await ensureRealDirectory(registeredPath, false);
  const worktreesRoot = await ensureRealDirectory(path.join(stateRoot, 'worktrees'), false);
  if (canonical !== expected || !inside(worktreesRoot, canonical)) throw new Error('Resume path does not match the session worktree registration');
  await validateGitMarker(canonical);
  const primaryGit = await realpath(await requireGit(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal));
  const worktreeGit = await realpath(await requireGit(canonical, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal));
  if (path.relative(primaryGit, worktreeGit) !== '') throw new Error('Registered worktree Git directory belongs to a different repository');
  const gitRoot = path.resolve(await requireGit(canonical, ['rev-parse', '--show-toplevel'], signal));
  if (gitRoot !== canonical) throw new Error('Registered worktree root has changed');
  const entries = await listWorktrees(projectRoot, signal);
  const entry = entries.find(item => path.resolve(item.path) === canonical);
  if (!entry || entry.branch !== `refs/heads/${registration.branchName}`) throw new Error('Git no longer registers the expected session worktree');
  const branch = (await requireGit(canonical, ['branch', '--show-current'], signal)).trim();
  if (branch !== registration.branchName) throw new Error('Registered worktree is checked out on a different branch');
  return { worktreePath: canonical, branchName: branch };
}

async function validateBranchName(projectRoot: string, branchName: string, signal?: AbortSignal) {
  if (branchName.length > 256 || branchName.startsWith('-') || /[\0\r\n]/.test(branchName)) throw new Error('Invalid worktree branch name');
  await requireGit(projectRoot, ['check-ref-format', '--branch', branchName], signal);
}

async function checkoutOverrides(projectRoot: string, signal?: AbortSignal) {
  const filters = await runGit(projectRoot, ['config', '--null', '--name-only', '--get-regexp', String.raw`^filter\..*\.(clean|smudge|process|required)$`], signal);
  if (filters.code !== 0 && filters.code !== 1) throw new Error('Could not inspect Git checkout filters');
  return localGitCheckoutOverrides(filters.stdout.split('\0').filter(Boolean));
}

async function rollbackNewWorktree(projectRoot: string, stateRoot: string, sessionId: string, branchName: string, baseCommit: string) {
  // Cleanup has its own deadline: the caller's aborted signal must not strand
  // infrastructure created before the session registration was published.
  await canonicalProjectRoot(projectRoot);
  const paths = stateRegistryPaths(stateRoot, sessionId);
  const entries = await listWorktrees(projectRoot);
  const entry = entries.find(item => path.relative(paths.worktreePath, item.path) === '');
  if (entry) {
    const worktree = await validateRegisteredWorktree({
      version: REGISTRY_VERSION, sessionId, projectRoot, worktreePath: paths.worktreePath, branchName, createdAt: Date.now(),
    }, projectRoot, stateRoot, sessionId, paths.worktreePath);
    if (await requireGit(worktree.worktreePath, ['rev-parse', '--verify', 'HEAD']) !== baseCommit) throw new Error('Preserving the new worktree because its HEAD changed');
    const overrides = await checkoutOverrides(projectRoot);
    const status = await requireGit(worktree.worktreePath, [...overrides, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored', '--ignore-submodules=none']);
    if (status) throw new Error('Preserving the new worktree because it contains user changes');
    await requireGit(projectRoot, [...overrides, 'worktree', 'remove', '--', paths.worktreePath]);
  } else {
    // Never traverse or remove an unregistered directory, including one swapped
    // in while Git or validation was failing.
    await ensureRealDirectory(paths.worktreesDir, false);
    const remaining = await lstat(paths.worktreePath).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
    if (remaining) throw new Error('Preserving an unregistered path left during worktree creation');
  }
  if ((await listWorktrees(projectRoot)).some(item => item.branch === `refs/heads/${branchName}`)) throw new Error('Preserving the new branch because another worktree uses it');
  // Compare-and-delete protects commits made after we reserved this branch.
  await requireGit(projectRoot, ['update-ref', '-d', `refs/heads/${branchName}`, baseCommit]);
}

async function validateBaseCommit(projectRoot: string, commit: string, signal?: AbortSignal) {
  commitOidSchema.parse(commit);
  if (await requireGit(projectRoot, ['cat-file', '-t', commit], signal) !== 'commit') throw new Error('Worktree base must be a commit object');
  return commit;
}

/** Inspect the original base without creating a registration or changing a worktree. */
export async function inspectWorktreeBase(options: {
  projectRoot: string; stateDir: string; sessionId: string; resumePath?: string; signal?: AbortSignal;
}): Promise<string | undefined> {
  z.string().uuid().parse(options.sessionId);
  const projectRoot = await canonicalProjectRoot(options.projectRoot, options.signal);
  const stateRoot = await ensureRealDirectory(path.resolve(options.stateDir), false);
  const paths = stateRegistryPaths(stateRoot, options.sessionId);
  await ensureRealDirectory(paths.registryDir, false);
  const registration = await readRegistration(paths.registryPath);
  if (!registration) throw new Error('Worktree is not registered to this session');
  await validateRegisteredWorktree(registration, projectRoot, stateRoot, options.sessionId, options.resumePath ?? registration.worktreePath, options.signal);
  return registration.baseCommit === undefined ? undefined : validateBaseCommit(projectRoot, registration.baseCommit, options.signal);
}

export async function prepareWorktree(options: PrepareWorktreeOptions): Promise<PreparedWorktree> {
  const input = z.object({
    projectRoot: z.string().min(1).max(8192), stateDir: z.string().min(1).max(8192), sessionId: z.string().uuid(),
    isolated: z.boolean(), resumePath: z.string().min(1).max(8192).optional(), branchName: z.string().min(1).max(256).optional(),
    baseCommit: commitOidSchema.optional(),
  }).strict().parse({
    projectRoot: options.projectRoot, stateDir: options.stateDir, sessionId: options.sessionId,
    isolated: options.isolated, resumePath: options.resumePath, branchName: options.branchName, baseCommit: options.baseCommit,
  });
  if (options.signal?.aborted) throw abortError(options.signal);
  const projectRoot = await canonicalProjectRoot(input.projectRoot, options.signal);

  if (!input.isolated) {
    if (input.resumePath) {
      const requested = path.resolve(input.resumePath);
      const stat = await lstat(requested);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await ensureRealDirectory(requested, false) !== projectRoot) throw new Error('Non-isolated resume path must be the exact project root');
    }
    const branchName = (await requireGit(projectRoot, ['branch', '--show-current'], options.signal)).trim();
    if (!branchName) throw new Error('Project root has no current branch');
    if (input.branchName && input.branchName !== branchName) throw new Error('Non-isolated worktree cannot change branches');
    if (input.baseCommit && await requireGit(projectRoot, ['rev-parse', '--verify', 'HEAD'], options.signal) !== await validateBaseCommit(projectRoot, input.baseCommit, options.signal)) throw new Error('Non-isolated worktree does not match the pinned base commit');
    return { worktreePath: projectRoot, branchName };
  }

  const requestedState = path.resolve(input.stateDir);
  if (inside(projectRoot, stateRegistryPaths(requestedState, input.sessionId).worktreePath)) throw new Error('Isolated worktree path must be outside the primary project root');
  await ensureRealDirectory(requestedState);
  const stateRoot = await realpath(requestedState);
  const paths = stateRegistryPaths(stateRoot, input.sessionId);
  // State outside the repository is normal; nesting a worktree in the primary
  // checkout would make it part of that user's untracked tree.
  if (inside(projectRoot, paths.worktreePath)) throw new Error('Isolated worktree path must be outside the primary project root');
  await ensureRealDirectory(paths.registryDir);
  await ensureRealDirectory(paths.worktreesDir);
  const release = await acquireSessionLock(paths.lockPath, options.signal);
  try {
    const registration = await readRegistration(paths.registryPath);
    if (registration) {
      const target = input.resumePath ?? registration.worktreePath;
      if (input.branchName && input.branchName !== registration.branchName) throw new Error('Requested branch does not match the registered session worktree');
      if (input.baseCommit && registration.baseCommit !== input.baseCommit) throw new Error('Requested base commit conflicts with the registered initial base (or legacy base is unknown)');
      if (input.baseCommit) await validateBaseCommit(projectRoot, input.baseCommit, options.signal);
      return await validateRegisteredWorktree(registration, projectRoot, stateRoot, input.sessionId, target, options.signal);
    }
    if (input.resumePath) throw new Error('Resume path is not registered to this session');

    const worktreePath = paths.worktreePath;
    try { await lstat(worktreePath); throw new Error('Unregistered worktree path already exists; refusing to reuse it'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const branchName = input.branchName ?? `ha/${input.sessionId}`;
    await validateBranchName(projectRoot, branchName, options.signal);
    const existing = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], options.signal);
    if (existing.code === 0) throw new Error('Requested worktree branch already exists');
    if (existing.code !== 1) throw new Error(`Could not verify requested branch${existing.stderr ? `: ${existing.stderr.trim()}` : ''}`);

    const overrides = await checkoutOverrides(projectRoot, options.signal);
    const baseCommit = await validateBaseCommit(projectRoot, input.baseCommit ?? await requireGit(projectRoot, ['rev-parse', '--verify', 'HEAD'], options.signal), options.signal);
    // Reserve the ref atomically so a failed concurrent creation cannot delete
    // a branch which belonged to another caller.
    if (options.signal?.aborted) throw abortError(options.signal);
    await requireGit(projectRoot, ['update-ref', `refs/heads/${branchName}`, baseCommit, '0'.repeat(baseCommit.length)]);
    try {
      if (options.signal?.aborted) throw abortError(options.signal);
      await requireGit(projectRoot, [...overrides, 'worktree', 'add', worktreePath, branchName], options.signal);
      const actual = await realpath(worktreePath);
      if (!inside(await realpath(paths.worktreesDir), actual)) throw new Error('Git created a worktree outside the configured state directory');
      const result = await validateRegisteredWorktree({
        version: REGISTRY_VERSION, sessionId: input.sessionId, projectRoot, worktreePath: actual, branchName, createdAt: Date.now(),
      }, projectRoot, stateRoot, input.sessionId, actual, options.signal);
      if (options.signal?.aborted) throw abortError(options.signal);
      await writeRegistration(paths.registryPath, {
        version: REGISTRY_VERSION, sessionId: input.sessionId, projectRoot, worktreePath: result.worktreePath,
        branchName: result.branchName, baseCommit, createdAt: Date.now(),
      });
      return result;
    } catch (error) {
      try { await rollbackNewWorktree(projectRoot, stateRoot, input.sessionId, branchName, baseCommit); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `${error instanceof Error ? error.message : 'Worktree creation failed'}; cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : 'unknown error'}`);
      }
      throw error;
    }
  } finally { await release(); }
}
