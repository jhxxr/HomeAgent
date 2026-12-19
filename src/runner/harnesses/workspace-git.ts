import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError } from '../../shared/protocol.js';
import { withinPlannedWrites } from '../../shared/workspace-git.js';
import type { ProjectConfig } from '../config.js';
import type { Policy } from '../policy.js';
import { localGitCheckoutOverrides } from './local-git.js';
import { gitOperation, runLocalGit } from './local-git-process.js';

const MAX_FILES = 20_000;
const MAX_SOURCES = 128;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_GIT_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const TIMEOUT_MS = 20_000;
const oidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'Expected a full lowercase Git object ID');
const uuidSchema = z.string().uuid().refine(value => value === value.toLowerCase(), 'Expected a lowercase UUID');
const revisionSchema = z.number().int().positive().max(2_147_483_647);
const taskIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const refPrefix = 'refs/homeagent/workspaces/';
const sourceSchema = z.object({
  ref: z.string().min(1).max(512), commitOid: oidSchema, treeOid: oidSchema,
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
const taskSourceSchema = sourceSchema.extend({ taskId: taskIdSchema, executionId: uuidSchema }).strict();
const sourceManifestSchema = z.object({ version: z.literal(1), workId: uuidSchema, revision: revisionSchema, base: sourceSchema, sources: z.array(taskSourceSchema).max(MAX_SOURCES) }).strict();
const conflictSchema = z.object({
  kind: z.enum(['content', 'ambiguous-input']), base: sourceSchema, ours: sourceSchema, theirs: sourceSchema,
  paths: z.array(z.string().max(4096)).max(MAX_FILES), sourceManifest: sourceManifestSchema,
}).strict();
const identity = { version: z.literal(1), workId: uuidSchema, revision: revisionSchema, treeOid: oidSchema };
const manifestSchema = z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('base'), base: z.object({ commitOid: oidSchema, treeOid: oidSchema }).strict() }).strict(),
  z.object({ ...identity, kind: z.literal('task'), base: sourceSchema, input: sourceSchema, taskId: taskIdSchema, executionId: uuidSchema, resolution: conflictSchema.optional() }).strict(),
  z.object({ ...identity, kind: z.literal('composition'), base: sourceSchema, sources: z.array(taskSourceSchema).max(MAX_SOURCES) }).strict(),
]);
export type WorkspaceGitManifest = z.infer<typeof manifestSchema>;
export type WorkspaceGitSource = z.infer<typeof sourceSchema>;
export type WorkspaceGitTaskSource = z.infer<typeof taskSourceSchema>;
export type WorkspaceGitSnapshot = WorkspaceGitSource & { manifest: WorkspaceGitManifest };
export type WorkspaceGitBase = WorkspaceGitSource & { manifest: Extract<WorkspaceGitManifest, { kind: 'base' }> };
export type WorkspaceGitTaskOutput = WorkspaceGitSource & { manifest: Extract<WorkspaceGitManifest, { kind: 'task' }> };
export type WorkspaceGitComposition = WorkspaceGitSource & { manifest: Extract<WorkspaceGitManifest, { kind: 'composition' }> };
export type WorkspaceGitView = WorkspaceGitBase | WorkspaceGitComposition;
export interface WorkspaceGitOptions {
  /** The exact canonical primary/task worktree root, with the current effective project policy. */
  project: ProjectConfig;
  policy: Policy;
  /** Must assert the current caller's git-write grant, including expiry/revocation. */
  authorize: () => unknown | Promise<unknown>;
  signal?: AbortSignal;
  /** Optional module output boundary; [] permits no source changes. */
  writePaths?: readonly string[];
}
export type WorkspaceGitConflict = z.infer<typeof conflictSchema>;
/** Local discovery hints only. Never part of a persisted Git receipt or a grant. */
export type WorkspaceInputChange = { path: string; status: 'A' | 'M' | 'D' };
export type WorkspaceGitCompositionResult = { status: 'composed'; snapshot: WorkspaceGitComposition; changes: WorkspaceInputChange[] }
  | { status: 'conflict'; conflict: WorkspaceGitConflict };

type Entry = { mode: '100644' | '100755'; oid: string };
type Tree = Map<string, Entry>;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sameEntry = (a: Entry | undefined, b: Entry | undefined) => a?.mode === b?.mode && a?.oid === b?.oid;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value: unknown) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function source(snapshot: WorkspaceGitSource): WorkspaceGitSource { return sourceSchema.parse(snapshotFields(snapshot)); }
function snapshotFields(value: WorkspaceGitSource) { return { ref: value.ref, commitOid: value.commitOid, treeOid: value.treeOid, manifestDigest: value.manifestDigest }; }
function taskSource(snapshot: WorkspaceGitTaskOutput): WorkspaceGitTaskSource {
  return { ...source(snapshot), taskId: snapshot.manifest.taskId, executionId: snapshot.manifest.executionId };
}
function sameSource(a: WorkspaceGitSource, b: WorkspaceGitSource) { return canonical(source(a)) === canonical(source(b)); }
function workRef(workId: string, revision: number) { return `${refPrefix}${uuidSchema.parse(workId)}/r${revisionSchema.parse(revision)}`; }
function snapshotRef(manifest: WorkspaceGitManifest) {
  const prefix = workRef(manifest.workId, manifest.revision);
  if (manifest.kind === 'base') return `${prefix}/base`;
  if (manifest.kind === 'task') return `${prefix}/tasks/${manifest.taskId}/executions/${manifest.executionId}`;
  return `${prefix}/compositions/${digest(manifest)}`;
}
function validateRef(ref: string) {
  if (!/^refs\/homeagent\/workspaces\/[0-9a-f-]{36}\/r[1-9][0-9]*\/(?:base|tasks\/[A-Za-z0-9_-]{1,64}\/executions\/[0-9a-f-]{36}|compositions\/[0-9a-f]{64})$/.test(ref)) throw new AppError('workspace_git_ref', 'Invalid immutable workspace ref', 409);
  const parts = ref.split('/'); uuidSchema.parse(parts[3]); revisionSchema.parse(Number(parts[4]!.slice(1)));
  if (parts[5] === 'tasks') uuidSchema.parse(parts[8]);
}
function parents(manifest: WorkspaceGitManifest): string[] {
  if (manifest.kind === 'base') return [manifest.base.commitOid];
  if (manifest.kind === 'task') return [...new Set([manifest.input.commitOid, ...(manifest.resolution ? [...manifest.resolution.sourceManifest.sources.map(item => item.commitOid), manifest.resolution.ours.commitOid] : [])])];
  return [manifest.base.commitOid, ...manifest.sources.map(item => item.commitOid)];
}
function commitBytes(manifest: WorkspaceGitManifest) {
  return Buffer.from(`tree ${manifest.treeOid}\n${parents(manifest).map(oid => `parent ${oid}\n`).join('')}author HomeAgent Workspace <workspace@homeagent.invalid> 0 +0000\ncommitter HomeAgent Workspace <workspace@homeagent.invalid> 0 +0000\n\nHomeAgent workspace snapshot v1\n${canonical(manifest)}\n`, 'utf8');
}
function parsePath(input: string) {
  if (!input || Buffer.byteLength(input) > 4096 || input.includes('\\') || input.startsWith('/') || /[\x00-\x1f\x7f<>:"|?*]/.test(input)
    || input.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new AppError('workspace_git_path', 'Unsupported or noncanonical repository-relative file path', 409);
  }
  if (input.split('/').some(part => ['.git', '.homeagent'].includes(part.toLowerCase()))) throw new AppError('denied_path', 'Private Git and HomeAgent state cannot be captured', 403);
  return input;
}
function text(buffer: Buffer) {
  const value = buffer.toString('utf8');
  if (!Buffer.from(value).equals(buffer)) throw new AppError('workspace_git_path', 'Non-UTF-8 Git paths are unsupported', 409);
  return value;
}
function records(buffer: Buffer) { return text(buffer).split('\0').filter(Boolean); }
async function realDirectory(directory: string) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const component of path.relative(current, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError('workspace_git_path', 'Git infrastructure requires real directories without symbolic links', 409);
  }
  const actual = await realpath(absolute);
  if (path.relative(absolute, actual) !== '') throw new AppError('workspace_git_path', 'Git infrastructure path changed', 409);
  return actual;
}

/** Only fixed local plumbing passes through this bounded, owned process runner. */
async function gitProcess(cwd: string, args: string[], options: { signal?: AbortSignal; input?: Buffer; index?: string; overrides?: string[] } = {}) {
  options.signal?.throwIfAborted();
  if ((options.input?.length ?? 0) > MAX_GIT_BYTES) throw new AppError('workspace_git_limit', 'Git command input exceeds limit', 409);
  return runLocalGit(cwd, [...(options.overrides ?? []), ...args], { ...options, timeoutMs: TIMEOUT_MS, maxBytes: MAX_GIT_BYTES });
}

class GitContext {
  readonly loaded = new Map<string, WorkspaceGitSnapshot>();
  readonly trees = new Map<string, Tree>();
  private readonly loading = new Set<string>();
  private overrides: string[] = [];
  private oidLength = 40;
  private hashAlgorithm: 'sha1' | 'sha256' = 'sha1';
  private common = '';
  private constructor(readonly options: WorkspaceGitOptions, readonly root: string) {}
  async guard() {
    this.options.signal?.throwIfAborted();
    this.options.policy.check(this.options.project);
    if (this.options.project.readOnly || !this.options.project.allowGitWrite) throw new AppError('git_write_disabled', 'Workspace snapshots require current Git write permission', 403);
    await this.options.authorize();
    this.options.signal?.throwIfAborted(); this.options.policy.check(this.options.project);
    if (this.options.project.readOnly || !this.options.project.allowGitWrite) throw new AppError('git_write_disabled', 'Workspace Git permission was revoked', 403);
  }
  async step<T>(operation: () => Promise<T>) { await this.guard(); const value = await operation(); await this.guard(); return value; }
  async git(args: string[], input?: Buffer, index?: string) {
    return this.step(() => gitProcess(this.root, args, { signal: this.options.signal, overrides: this.overrides, input, index }));
  }
  async require(args: string[], input?: Buffer, index?: string) {
    const result = await this.git(args, input, index);
    if (result.code !== 0) throw new AppError('workspace_git_command', `Fixed Git ${args[0]} failed: ${result.stderr.trim().slice(0, 1000)}`, 409);
    return result.stdout;
  }
  oid(value: string) {
    oidSchema.parse(value);
    if (value.length !== this.oidLength) throw new AppError('workspace_git_oid', 'Git object ID has the wrong repository format', 409);
    return value;
  }
  static async create(options: WorkspaceGitOptions) {
    const context = new GitContext(options, path.resolve(options.project.root));
    await context.step(() => realDirectory(context.root));
    const marker = await context.step(() => lstat(path.join(context.root, '.git')));
    if (marker.isSymbolicLink() || !marker.isDirectory() && (!marker.isFile() || marker.nlink !== 1)) throw new AppError('workspace_git_path', 'Unsafe Git directory marker', 409);
    const [root, directory, format, end, extra] = text(await context.require(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-object-format'])).split(/\r?\n/);
    if (!root || !directory || end !== '' || extra !== undefined || !path.isAbsolute(root) || !path.isAbsolute(directory) || path.relative(context.root, root) !== '') {
      throw new AppError('workspace_git_path', 'Project must be the exact Git worktree root with unambiguous paths', 409);
    }
    const common = await context.step(() => realDirectory(directory));
    context.common = common;
    await context.safeDirectory('objects');
    await context.safeDirectory('refs');
    if (options.project.gitCommonDir && path.relative(common, options.project.gitCommonDir) !== '') throw new AppError('workspace_git_path', 'Worktree belongs to a different Git common directory', 409);
    if (format !== 'sha1' && format !== 'sha256') throw new AppError('workspace_git_oid', 'Unsupported Git object format', 409);
    context.hashAlgorithm = format; context.oidLength = format === 'sha1' ? 40 : 64;
    const filters = await context.git(['config', '--null', '--name-only', '--get-regexp', String.raw`^filter\..*\.(clean|smudge|process|required)$`]);
    if (filters.code !== 0 && filters.code !== 1) throw new AppError('workspace_git_command', 'Cannot inspect repository filter configuration', 409);
    context.overrides = localGitCheckoutOverrides(records(filters.stdout));
    return context;
  }
  async safeDirectory(relative: string) {
    await this.step(() => realDirectory(this.common));
    let current = this.common;
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      const stat = await this.step(() => lstat(current).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }));
      if (!stat) break;
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError('workspace_git_path', 'Unsafe Git object or ref directory', 409);
    }
  }
  async safeRef(ref: string) {
    validateRef(ref); await this.safeDirectory(ref.split('/').slice(0, -1).join('/'));
    const stat = await this.step(() => lstat(path.join(this.common, ref)).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }));
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new AppError('workspace_git_ref', 'Unsafe immutable ref file', 409);
    const packed = await this.step(() => lstat(path.join(this.common, 'packed-refs')).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }));
    if (packed && (!packed.isFile() || packed.isSymbolicLink() || packed.nlink !== 1)) throw new AppError('workspace_git_ref', 'Unsafe packed ref file', 409);
  }
  async resolve(filename: string, allowMissing = true) {
    parsePath(filename);
    const resolved = await this.step(() => this.options.policy.resolve(this.options.project, filename, allowMissing));
    let current = this.root;
    for (const part of filename.split('/')) {
      current = path.join(current, part);
      const actual = await this.step(() => realpath(current).catch(error => { if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }));
      if (!actual) break;
      if (path.relative(current, actual) !== '') throw new AppError('workspace_git_path', 'Filesystem aliases cannot expose noncanonical or private paths', 409);
    }
    return resolved;
  }
  async tree(oid: string): Promise<Tree> {
    this.oid(oid);
    const cached = this.trees.get(oid); if (cached) return cached;
    const entries = records(await this.require(['ls-tree', '-r', '-z', '--full-tree', oid]));
    if (entries.length > MAX_FILES) throw new AppError('workspace_git_limit', 'Repository tree exceeds file limit', 409);
    const result: Tree = new Map();
    for (const record of entries) {
      const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(record);
      if (!match) throw new AppError('workspace_git_tree', 'Only ordinary file blobs are supported; symlinks and submodules are rejected', 409);
      const filename = parsePath(match[3]!); await this.resolve(filename);
      result.set(filename, { mode: match[1] as Entry['mode'], oid: this.oid(match[2]!) });
    }
    if (structuralConflicts(result).length) throw new AppError('workspace_git_tree', 'Repository contains ambiguous file paths', 409);
    this.trees.set(oid, result); return result;
  }
  async commitTree(commit: string) {
    const bytes = await this.require(['cat-file', 'commit', this.oid(commit)]);
    const tree = /^tree ([0-9a-f]+)\n/.exec(text(bytes))?.[1];
    if (!tree) throw new AppError('workspace_git_commit', 'Invalid commit object', 409);
    return this.oid(tree);
  }
  async ref(ref: string) {
    await this.safeRef(ref);
    const result = await this.git(['rev-parse', '--verify', '--quiet', ref]);
    if (result.code === 1) return undefined;
    if (result.code !== 0) throw new AppError('workspace_git_ref', 'Cannot inspect immutable workspace ref', 409);
    const symbolic = await this.git(['symbolic-ref', '--quiet', ref]);
    if (symbolic.code !== 1) throw new AppError('workspace_git_ref', 'Workspace refs must be direct immutable refs, never symbolic refs', 409);
    return this.oid(text(result.stdout).trim());
  }
  // A first pin looks up a ref by name. All dependency loads additionally
  // require the exact descriptor. Both paths validate the same bytes once.
  async load(requested: string): Promise<WorkspaceGitSnapshot | undefined>;
  async load(requested: WorkspaceGitSource): Promise<WorkspaceGitSnapshot>;
  async load(requested: string | WorkspaceGitSource): Promise<WorkspaceGitSnapshot | undefined> {
    const ref = typeof requested === 'string' ? requested : requested.ref;
    const expected = typeof requested === 'string' ? undefined : source(requested);
    validateRef(ref);
    if (expected) { this.oid(expected.commitOid); this.oid(expected.treeOid); }
    const cached = this.loaded.get(ref);
    if (cached) { if (expected && !sameSource(cached, expected)) throw new AppError('workspace_git_manifest', 'Conflicting immutable input descriptors', 409); return cached; }
    if (this.loading.has(ref) || this.loading.size + this.loaded.size >= MAX_SOURCES * 4 + 4) throw new AppError('workspace_git_manifest', 'Cyclic or excessive workspace ancestry', 409);
    this.loading.add(ref);
    try {
      const commitOid = await this.ref(ref);
      if (!commitOid && !expected) return undefined;
      if (!commitOid || expected && commitOid !== expected.commitOid) throw new AppError('workspace_git_ref', 'Immutable input ref is missing or changed', 409);
      const bytes = await this.require(['cat-file', 'commit', commitOid]);
      if (bytes.length > MAX_MANIFEST_BYTES) throw new AppError('workspace_git_limit', 'Workspace manifest exceeds limit', 409);
      const body = text(bytes).split('\n\n').slice(1).join('\n\n');
      const marker = 'HomeAgent workspace snapshot v1\n';
      if (!body.startsWith(marker)) throw new AppError('workspace_git_manifest', 'Commit is not a workspace snapshot', 409);
      const manifest = manifestSchema.parse(JSON.parse(body.slice(marker.length)));
      const descriptor = { ref, commitOid, treeOid: manifest.treeOid, manifestDigest: digest(manifest) };
      if (expected && !sameSource(expected, descriptor) || snapshotRef(manifest) !== ref || !bytes.equals(commitBytes(manifest))) throw new AppError('workspace_git_manifest', 'Workspace commit does not match its deterministic manifest', 409);
      await this.tree(manifest.treeOid);
      const snapshot = { ...descriptor, manifest };
      if (manifest.kind === 'base') {
        if (manifest.treeOid !== manifest.base.treeOid || await this.commitTree(manifest.base.commitOid) !== manifest.base.treeOid) throw new AppError('workspace_git_manifest', 'Pinned repository base differs from its tree', 409);
      } else {
        const base = await this.load(manifest.base);
        if (base.manifest.kind !== 'base' || base.manifest.workId !== manifest.workId || base.manifest.revision !== manifest.revision) throw new AppError('workspace_git_manifest', 'Snapshot has an incompatible pinned base', 409);
        if (manifest.kind === 'task') {
          const input = await this.load(manifest.input);
          if (input.manifest.kind === 'task' || !sameSource(input.manifest.kind === 'base' ? input : input.manifest.base, base)) throw new AppError('workspace_git_manifest', 'Task input is not a composition of its pinned base', 409);
          if (input.manifest.kind === 'composition' && input.manifest.sources.some(item => item.taskId === manifest.taskId)) throw new AppError('workspace_git_manifest', 'Task cannot consume a previous execution of itself', 409);
          if (manifest.resolution) {
            if (input.manifest.kind !== 'base') throw new AppError('workspace_git_manifest', 'Integration repair must bind its original pinned base', 409);
            const analyzed = await this.validateConflict(base as WorkspaceGitBase, manifest.resolution);
            await this.validateResolutionTree(base as WorkspaceGitBase, analyzed.all, await this.tree(manifest.treeOid));
            if (manifest.resolution.sourceManifest.sources.some(item => item.taskId === manifest.taskId)) throw new AppError('workspace_git_manifest', 'Integration repair must have its own task identity', 409);
          }
        } else {
          const tasks: WorkspaceGitTaskOutput[] = [];
          for (const item of manifest.sources) {
            const task = await this.load(item);
            if (task.manifest.kind !== 'task' || task.manifest.taskId !== item.taskId || task.manifest.executionId !== item.executionId || !sameSource(task.manifest.base, base)) throw new AppError('workspace_git_manifest', 'Composition source is not the expected task output', 409);
            tasks.push(task as WorkspaceGitTaskOutput);
          }
          const ordered = await this.ordered(tasks);
          if (!ordered || canonical(ordered.map(taskSource)) !== canonical(manifest.sources)) throw new AppError('workspace_git_manifest', 'Composition is not in canonical dependency order', 409);
          const merged = await this.merge(base as WorkspaceGitBase, ordered);
          if (merged.conflict || !sameTree(merged.tree, await this.tree(manifest.treeOid))) throw new AppError('workspace_git_manifest', 'Composition tree does not match its source outputs', 409);
        }
      }
      this.loaded.set(ref, snapshot); return snapshot;
    } finally { this.loading.delete(ref); }
  }
  async publish(manifest: WorkspaceGitManifest): Promise<WorkspaceGitSnapshot> {
    manifestSchema.parse(manifest);
    const ref = snapshotRef(manifest), manifestDigest = digest(manifest), bytes = commitBytes(manifest);
    if (bytes.length > MAX_MANIFEST_BYTES) throw new AppError('workspace_git_limit', 'Workspace manifest exceeds limit', 409);
    const expected = createHash(this.hashAlgorithm).update(`commit ${bytes.length}\0`).update(bytes).digest('hex');
    await this.safeDirectory(`objects/${expected.slice(0, 2)}`);
    const commitOid = this.oid(text(await this.require(['hash-object', '-t', 'commit', '-w', '--stdin'], bytes)).trim());
    if (commitOid !== expected) throw new AppError('workspace_git_oid', 'Git returned an unexpected commit object ID', 409);
    const existing = await this.ref(ref);
    if (existing && existing !== commitOid) throw new AppError('workspace_git_immutable', 'This work base or task execution already has a different immutable output; retain it and use a new execution identity', 409);
    if (!existing) {
      try {
        await this.safeRef(ref);
        const updated = await this.git(['update-ref', '--no-deref', ref, commitOid, '0'.repeat(this.oidLength)]);
        if (updated.code !== 0 && await this.ref(ref) !== commitOid) throw new AppError('workspace_git_cas', 'Immutable ref compare-and-create failed; existing outputs were preserved', 409);
      } catch (error) {
        // A timeout/abort can arrive after update-ref succeeded. Inspect once;
        // never repeat the write or delete a possibly published source ref.
        const observed = await gitProcess(this.root, ['rev-parse', '--verify', '--quiet', ref], { overrides: this.overrides }).catch(() => undefined);
        if (observed?.code === 0 && text(observed.stdout).trim() === commitOid && error instanceof Error) {
          throw new AppError('workspace_git_interrupted', `Workspace ref was saved before interruption; inspect it before retrying: ${error.message}`, 409);
        }
        throw error;
      }
    }
    await this.guard();
    return { ref, commitOid, treeOid: manifest.treeOid, manifestDigest, manifest };
  }
  async writeTree(tree: Tree, verifiedTreeOid?: string) {
    if (tree.size > MAX_FILES || structuralConflicts(tree).length) throw new AppError('workspace_git_tree', 'Output tree has excessive or ambiguous file paths', 409);
    const objects = new Set<string>(), expected = this.treeOidFor(tree, objects);
    if (verifiedTreeOid !== undefined && expected !== verifiedTreeOid) throw new AppError('verification_stale', 'Source changed after its final verification snapshot; no output was published', 409);
    const stateRoot = await this.step(() => realDirectory(this.options.policy.config.stateDir));
    await this.guard();
    const directory = await mkdtemp(path.join(stateRoot, 'workspace-git-'));
    const index = path.join(directory, 'index');
    try {
      await this.guard();
      await this.require(['read-tree', '--empty'], undefined, index);
      const info = Buffer.from([...tree].sort(([a], [b]) => compare(a, b)).map(([filename, entry]) => `${entry.mode} ${this.oid(entry.oid)}\t${parsePath(filename)}\0`).join(''));
      if (info.length) await this.require(['update-index', '-z', '--index-info'], info, index);
      for (const prefix of new Set([...objects].map(oid => oid.slice(0, 2)))) await this.safeDirectory(`objects/${prefix}`);
      const oid = this.oid(text(await this.require(['write-tree'], undefined, index)).trim());
      if (oid !== expected) throw new AppError('workspace_git_oid', 'Git returned an unexpected tree object ID', 409);
      this.trees.set(oid, new Map(tree)); return oid;
    } finally {
      // Only our uniquely created temporary index is disposable. Cleanup may
      // finish after revocation; it never touches Git refs or operator indexes.
      await realDirectory(directory);
      for (const filename of [index, `${index}.lock`]) {
        const stat = await lstat(filename).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
        if (stat) {
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new AppError('workspace_git_path', 'Preserving an unsafe temporary index path', 409);
          await unlink(filename);
        }
      }
      await rmdir(directory);
    }
  }
  async blob(filename: string, input: Entry | undefined, persist: boolean): Promise<Entry | undefined> {
    const resolved = await this.resolve(filename);
    await this.guard();
    let handle;
    try { handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { await this.guard(); return undefined; } throw error; }
    try {
      await this.guard();
      const before = await this.step(() => handle.stat());
      if (before.isDirectory()) return undefined; // A file replaced by a directory is a deletion plus newly discovered files.
      if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES) throw new AppError('workspace_git_file', 'Snapshot files must be ordinary, unlinked files within the size limit', 409);
      const chunks: Buffer[] = []; let length = 0;
      for (;;) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_FILE_BYTES + 1 - length));
        const read = await this.step(() => handle.read(chunk, 0, chunk.length, length));
        if (!read.bytesRead) break;
        length += read.bytesRead;
        if (length > MAX_FILE_BYTES) throw new AppError('workspace_git_limit', 'Snapshot file grew past the size limit', 409);
        chunks.push(chunk.subarray(0, read.bytesRead));
      }
      const after = await this.step(() => handle.stat()); await this.resolve(filename);
      const current = await this.step(() => lstat(resolved));
      if (before.ino !== after.ino || before.dev !== after.dev || current.ino !== after.ino || current.dev !== after.dev || before.size !== after.size || after.size !== length || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1 || current.nlink !== 1) throw new AppError('workspace_git_changed', 'File changed during snapshot; inspect it before retrying', 409);
      const hash = createHash(this.hashAlgorithm).update(`blob ${length}\0`);
      for (const chunk of chunks) hash.update(chunk);
      const oid = hash.digest('hex');
      // Never persist an out-of-scope blob, even as an unreferenced Git object.
      if (persist && oid !== input?.oid && withinPlannedWrites(filename, this.options.writePaths)) {
        await this.safeDirectory(`objects/${oid.slice(0, 2)}`);
        const written = text(await this.require(['hash-object', '--no-filters', '-w', '--stdin'], Buffer.concat(chunks, length))).trim();
        if (written !== oid) throw new AppError('workspace_git_oid', 'Git returned an unexpected blob object ID', 409);
      }
      return { oid, mode: process.platform === 'win32' && input ? input.mode : (before.mode & 0o111) ? '100755' : '100644' };
    } finally { await handle.close(); }
  }
  async ordered(tasks: WorkspaceGitTaskOutput[]) {
    const dependencyIds = new Map<string, string[]>();
    for (const task of tasks) {
      const input = await this.load(task.manifest.input);
      const sources = task.manifest.resolution?.sourceManifest.sources ?? (input.manifest.kind === 'composition' ? input.manifest.sources : []);
      dependencyIds.set(task.ref, sources.map(item => item.ref));
    }
    const initial = orderTasks(tasks, dependencyIds); if (!initial) return undefined;
    const { replaced, ambiguous } = await this.replacements(initial);
    if (ambiguous) return initial; // The caller records a structured repair conflict.
    const owners = new Map<string, string>();
    for (const repair of initial.filter(task => !replaced.has(task.commitOid))) {
      for (const item of repair.manifest.resolution?.sourceManifest.sources ?? []) owners.set(item.ref, repair.ref);
    }
    for (const task of initial.filter(item => !replaced.has(item.commitOid))) {
      const dependencies = dependencyIds.get(task.ref)!;
      // A consumer of replaced leaves must see their active repair first. This
      // also makes any saved conflict prefix a complete, reproducible view.
      for (const dependency of [...dependencies]) {
        const owner = owners.get(dependency);
        if (owner && owner !== task.ref && !dependencies.includes(owner)) dependencies.push(owner);
      }
    }
    return orderTasks(tasks, dependencyIds);
  }
  async collect(base: WorkspaceGitBase, descriptors: readonly WorkspaceGitSource[]) {
    const tasks = new Map<string, WorkspaceGitTaskOutput>();
    const visit = async (descriptor: WorkspaceGitSource) => {
      const snapshot = await this.load(descriptor);
      if (snapshot.manifest.kind !== 'task' || !sameSource(snapshot.manifest.base, base)) throw new AppError('workspace_git_manifest', 'Composition task output has a different pinned base', 409);
      if (tasks.has(snapshot.ref)) return;
      if (tasks.size >= MAX_SOURCES) throw new AppError('workspace_git_limit', 'Too many transitive composition sources', 409);
      const task = snapshot as WorkspaceGitTaskOutput; tasks.set(task.ref, task);
      const input = await this.load(task.manifest.input);
      for (const item of task.manifest.resolution?.sourceManifest.sources ?? (input.manifest.kind === 'composition' ? input.manifest.sources : [])) await visit(item);
    };
    for (const descriptor of descriptors) await visit(descriptor);
    return [...tasks.values()].sort((a, b) => compare(a.manifest.taskId, b.manifest.taskId) || compare(a.manifest.executionId, b.manifest.executionId));
  }
  async replacements(tasks: WorkspaceGitTaskOutput[]) {
    const replaced = new Set<string>(), owners = new Map<string, string>();
    // A later repair may explicitly replace a previous repair. Only active
    // repairs claim leaves; unrelated competing repairs remain a conflict.
    for (const task of [...tasks].reverse()) {
      if (replaced.has(task.commitOid)) continue;
      for (const item of task.manifest.resolution?.sourceManifest.sources ?? []) {
        const previous = owners.get(item.commitOid);
        if (previous && previous !== task.commitOid) return { replaced, ambiguous: [previous, task.commitOid] };
        owners.set(item.commitOid, task.commitOid); replaced.add(item.commitOid);
      }
    }
    return { replaced, ambiguous: undefined };
  }
  async analyze(base: WorkspaceGitBase, descriptors: readonly WorkspaceGitSource[]) {
    const all = await this.collect(base, descriptors);
    const sourceManifest: WorkspaceGitConflict['sourceManifest'] = { version: 1, workId: base.manifest.workId, revision: base.manifest.revision, base: source(base), sources: all.map(taskSource) };
    const ordered = await this.ordered(all);
    if (!ordered) throw new AppError('workspace_git_manifest', 'Composition has missing or cyclic dependency ancestry', 409);
    sourceManifest.sources = ordered.map(taskSource);
    const replacement = await this.replacements(ordered);
    const active = ordered.filter(task => !replacement.replaced.has(task.commitOid));
    const repeated = active.find((task, index) => active.slice(0, index).some(other => other.manifest.taskId === task.manifest.taskId));
    if (repeated) {
      const ours = active.find(task => task.manifest.taskId === repeated.manifest.taskId)!;
      return { all: ordered, sourceManifest, conflict: { kind: 'ambiguous-input' as const, base: source(base), ours: source(ours), theirs: source(repeated), paths: [], sourceManifest }, tree: new Map(await this.tree(base.treeOid)), prefix: [] as WorkspaceGitTaskOutput[] };
    }
    if (replacement.ambiguous) {
      const ours = ordered.find(task => task.commitOid === replacement.ambiguous![0])!, theirs = ordered.find(task => task.commitOid === replacement.ambiguous![1])!;
      return { all: ordered, sourceManifest, conflict: { kind: 'ambiguous-input' as const, base: source(base), ours: source(ours), theirs: source(theirs), paths: [], sourceManifest }, tree: new Map(await this.tree(base.treeOid)), prefix: [] as WorkspaceGitTaskOutput[] };
    }
    const merged = await this.merge(base, ordered);
    if (merged.conflict) {
      const task = ordered[merged.conflict.index]!;
      const prefix = await this.ordered(await this.collect(base, merged.applied.map(source)));
      if (!prefix) throw new AppError('workspace_git_manifest', 'Conflict prefix has invalid dependency ancestry', 409);
      const ours = prefix.length ? await this.compositionDescriptor(base, merged.tree, prefix) : source(base);
      return { all: ordered, sourceManifest, conflict: { kind: 'content' as const, base: task.manifest.input, ours, theirs: source(task), paths: merged.conflict.paths, sourceManifest }, tree: merged.tree, prefix };
    }
    return { all: ordered, sourceManifest, conflict: undefined, tree: merged.tree, prefix: ordered };
  }
  async compositionDescriptor(base: WorkspaceGitBase, tree: Tree, tasks: WorkspaceGitTaskOutput[]) {
    // Compute the exact tree and commit IDs without publishing or writing an index.
    const treeOid = this.treeOidFor(tree);
    const manifest = { version: 1 as const, kind: 'composition' as const, workId: base.manifest.workId, revision: base.manifest.revision, base: source(base), sources: tasks.map(taskSource), treeOid };
    const bytes = commitBytes(manifest);
    const commitOid = createHash(this.hashAlgorithm).update(`commit ${bytes.length}\0`).update(bytes).digest('hex');
    return { ref: snapshotRef(manifest), commitOid, treeOid, manifestDigest: digest(manifest) };
  }
  treeOidFor(tree: Tree, objects?: Set<string>) {
    type Directory = { files: Map<string, Entry>; directories: Map<string, Directory> };
    const root: Directory = { files: new Map(), directories: new Map() };
    for (const [filename, entry] of tree) {
      const parts = filename.split('/'), name = parts.pop()!; let directory = root;
      for (const part of parts) {
        if (!directory.directories.has(part)) directory.directories.set(part, { files: new Map(), directories: new Map() });
        directory = directory.directories.get(part)!;
      }
      directory.files.set(name, entry);
    }
    const hashDirectory = (directory: Directory): string => {
      const entries: Array<{ name: string; mode: string; oid: string; key: Buffer }> = [...directory.files].map(([name, entry]) => ({ name, mode: entry.mode, oid: entry.oid, key: Buffer.from(name) }));
      for (const [name, child] of directory.directories) entries.push({ name, mode: '40000', oid: hashDirectory(child), key: Buffer.from(`${name}/`) });
      const bytes = Buffer.concat(entries.sort((a, b) => Buffer.compare(a.key, b.key)).flatMap(entry => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.oid, 'hex')]));
      const oid = createHash(this.hashAlgorithm).update(`tree ${bytes.length}\0`).update(bytes).digest('hex');
      objects?.add(oid); return oid;
    };
    return hashDirectory(root);
  }
  async validateConflict(base: WorkspaceGitBase, raw: WorkspaceGitConflict) {
    const conflict = conflictSchema.parse(raw);
    if (!sameSource(conflict.sourceManifest.base, base) || conflict.sourceManifest.workId !== base.manifest.workId || conflict.sourceManifest.revision !== base.manifest.revision) throw new AppError('workspace_git_conflict', 'Conflict provenance belongs to another work base', 409);
    const analyzed = await this.analyze(base, conflict.sourceManifest.sources);
    if (!analyzed.conflict || canonical(analyzed.conflict) !== canonical(conflict)) throw new AppError('workspace_git_conflict', 'Conflict changed or does not match its immutable source manifest', 409);
    await this.load(conflict.base); await this.load(conflict.ours); await this.load(conflict.theirs);
    return analyzed;
  }
  async validateResolutionTree(base: WorkspaceGitBase, tasks: WorkspaceGitTaskOutput[], tree: Tree) {
    // Disjoint dependency edits remain mandatory. Only incompatible paths may
    // be selected/reworked freely; dropping another module is rejected.
    const expected = new Map(await this.tree(base.treeOid)), changed = new Set<string>(), incompatible = new Set<string>();
    const replacements = await this.replacements(tasks);
    for (const task of tasks) {
      if (replacements.replaced.has(task.commitOid)) continue;
      const input = await this.tree(task.manifest.input.treeOid), output = await this.tree(task.treeOid);
      for (const filename of new Set([...input.keys(), ...output.keys()])) {
        const original = input.get(filename), theirs = output.get(filename), ours = expected.get(filename);
        if (sameEntry(original, theirs)) continue;
        changed.add(filename);
        if (!sameEntry(ours, original) && !sameEntry(ours, theirs)) incompatible.add(filename);
        if (theirs) expected.set(filename, theirs); else expected.delete(filename);
      }
    }
    for (const filename of structuralConflicts(expected)) incompatible.add(filename);
    const overlaps = (filename: string) => [...incompatible].some(conflict => filename === conflict || filename.startsWith(`${conflict}/`) || conflict.startsWith(`${filename}/`));
    const missing = [...changed].filter(filename => !overlaps(filename) && !sameEntry(tree.get(filename), expected.get(filename)));
    if (missing.length) throw new AppError('workspace_git_repair_incomplete', `Repair omitted nonconflicting dependency edits: ${missing.sort(compare).slice(0, 20).join(', ')}`, 409);
  }
  async saveComposition(base: WorkspaceGitBase, tree: Tree, tasks: WorkspaceGitTaskOutput[]) {
    return await this.publish({ version: 1, kind: 'composition', workId: base.manifest.workId, revision: base.manifest.revision, base: source(base), sources: tasks.map(taskSource), treeOid: await this.writeTree(tree) }) as WorkspaceGitComposition;
  }
  async merge(base: WorkspaceGitBase, tasks: WorkspaceGitTaskOutput[]) {
    const { replaced, ambiguous } = await this.replacements(tasks);
    if (ambiguous) throw new AppError('workspace_git_conflict', 'Competing integration repairs have ambiguous source provenance', 409);
    const activeIds = tasks.filter(task => !replaced.has(task.commitOid)).map(task => task.manifest.taskId);
    if (new Set(activeIds).size !== activeIds.length) throw new AppError('workspace_git_conflict', 'Composition contains competing outputs of the same task', 409);
    let tree = new Map(await this.tree(base.treeOid));
    const applied: WorkspaceGitTaskOutput[] = [];
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index]!;
      if (replaced.has(task.commitOid)) continue;
      const input = await this.tree(task.manifest.input.treeOid), output = await this.tree(task.treeOid);
      const next = new Map(tree), conflicts: string[] = [];
      for (const filename of new Set([...input.keys(), ...output.keys()])) {
        const original = input.get(filename), theirs = output.get(filename), ours = tree.get(filename);
        if (sameEntry(original, theirs)) continue;
        if (!sameEntry(ours, original) && !sameEntry(ours, theirs)) { conflicts.push(filename); continue; }
        if (theirs) next.set(filename, theirs); else next.delete(filename);
      }
      conflicts.push(...structuralConflicts(next));
      if (conflicts.length) return { tree, applied, conflict: { index, paths: [...new Set(conflicts)].sort(compare) } };
      tree = next; applied.push(task);
    }
    return { tree, applied, conflict: undefined };
  }
}

function structuralConflicts(tree: Tree) {
  const paths = new Map<string, { name: string; origin: string; file: boolean }>(), conflicts = new Set<string>();
  for (const filename of tree.keys()) {
    const parts = filename.split('/');
    for (let length = 1; length <= parts.length; length++) {
      const name = parts.slice(0, length).join('/'), key = name.normalize('NFC').toLowerCase(), file = length === parts.length;
      const other = paths.get(key);
      if (other && (other.name !== name || other.file !== file)) { conflicts.add(other.origin); conflicts.add(filename); }
      if (!other) paths.set(key, { name, origin: filename, file });
    }
  }
  return [...conflicts].sort(compare);
}
function sameTree(a: Tree, b: Tree) { return a.size === b.size && [...a].every(([filename, entry]) => sameEntry(entry, b.get(filename))); }
function orderTasks(tasks: WorkspaceGitTaskOutput[], dependencyIds: Map<string, string[]>): WorkspaceGitTaskOutput[] | undefined {
  const remaining = new Map(tasks.map(task => [task.ref, task]));
  if (remaining.size !== tasks.length) return undefined;
  const ordered: WorkspaceGitTaskOutput[] = [], done = new Set<string>();
  while (remaining.size) {
    const ready = [...remaining.values()].filter(task => (dependencyIds.get(task.ref) ?? []).every(ref => done.has(ref))).sort((a, b) => compare(a.manifest.taskId, b.manifest.taskId) || compare(a.manifest.executionId, b.manifest.executionId));
    if (!ready.length) return undefined;
    const next = ready[0]!; remaining.delete(next.ref); done.add(next.ref); ordered.push(next);
  }
  return ordered;
}

/** Pin HEAD once, or an explicitly validated full commit OID. The saved base never moves. */
export const pinWorkspaceBase = gitOperation(async (options: WorkspaceGitOptions & { workId: string; revision: number; baseCommit?: string; expectedBase?: WorkspaceGitBase }): Promise<WorkspaceGitBase> => {
  const ref = `${workRef(options.workId, options.revision)}/base`;
  if (options.baseCommit !== undefined) oidSchema.parse(options.baseCommit);
  const context = await GitContext.create(options), existing = await context.load(ref);
  if (options.expectedBase && (!existing || canonical(options.expectedBase) !== canonical(existing))) {
    throw new AppError('work_base_binding', 'Assigned workspace base differs from its immutable local ref', 409);
  }
  if (existing) {
    if (existing.manifest.kind !== 'base' || options.baseCommit && existing.manifest.base.commitOid !== options.baseCommit) throw new AppError('workspace_git_immutable', 'Requested repository base conflicts with the saved work base', 409);
    return existing as WorkspaceGitBase;
  }
  const commitOid = options.baseCommit ?? text(await context.require(['rev-parse', '--verify', 'HEAD'])).trim();
  const treeOid = await context.commitTree(commitOid); await context.tree(treeOid);
  return await context.publish({ version: 1, kind: 'base', workId: options.workId, revision: options.revision, base: { commitOid, treeOid }, treeOid }) as WorkspaceGitBase;
});
export const readWorkspaceBase = gitOperation(async (options: WorkspaceGitOptions & { workId: string; revision: number }): Promise<WorkspaceGitBase | undefined> => {
  const context = await GitContext.create(options), snapshot = await context.load(`${workRef(options.workId, options.revision)}/base`);
  if (snapshot && snapshot.manifest.kind !== 'base') throw new AppError('workspace_git_manifest', 'Expected the pinned work base', 409);
  return snapshot as WorkspaceGitBase | undefined;
});
export const validateWorkspaceSnapshot = gitOperation(async (options: WorkspaceGitOptions & { snapshot: WorkspaceGitSnapshot }): Promise<void> => {
  const context = await GitContext.create(options), snapshot = await context.load(source(options.snapshot));
  if (canonical(snapshot.manifest) !== canonical(options.snapshot.manifest)) throw new AppError('workspace_git_manifest', 'Supplied manifest differs from the immutable commit', 409);
});

async function captureTree(context: GitContext, input: WorkspaceGitView, mode: 'fingerprint' | 'capture', paths?: readonly string[]) {
  if (paths && context.options.writePaths) throw new AppError('workspace_write_scope', 'Scoped output requires a complete tree scan', 409);
  const tree = new Map(await context.tree(input.treeOid));
  const filenames = paths ? [...paths].map(parsePath) : [...new Set([...tree.keys(), ...records(await context.require(['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--']))])];
  if (filenames.length > MAX_FILES || new Set(filenames).size !== filenames.length) throw new AppError('workspace_git_limit', 'Snapshot file list is excessive or contains duplicates', 409);
  let total = 0;
  for (const filename of filenames.sort(compare)) {
    try {
      const resolved = await context.resolve(filename);
      const stat = await context.step(() => lstat(resolved).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }));
      total += stat?.size ?? 0;
      if (total > MAX_BYTES) throw new AppError('workspace_git_limit', 'Snapshot total file size exceeds limit', 409);
    } catch (error) {
      if (!paths && !tree.has(filename) && error instanceof AppError && ['denied_path', 'private_state'].includes(error.code)) continue;
      throw error;
    }
    const blob = await context.blob(filename, tree.get(filename), mode === 'capture');
    if (!sameEntry(tree.get(filename), blob) && !withinPlannedWrites(filename, context.options.writePaths)) {
      throw new AppError('workspace_write_scope', `Change outside the planned module paths: ${filename}. Inspect the worktree before continuing.`, 409);
    }
    if (blob) tree.set(filename, blob); else tree.delete(filename);
  }
  return tree;
}

/** Fingerprint the complete allowed source view without writing objects, an index or refs. */
export const fingerprintWorkspaceTree = gitOperation(async (options: WorkspaceGitOptions & { input: WorkspaceGitView; paths?: readonly string[] }): Promise<{ treeOid: string }> => {
  if (options.paths) { if (options.paths.length > MAX_FILES) throw new AppError('workspace_git_limit', 'Too many fingerprint paths', 409); options.paths.forEach(parsePath); }
  const context = await GitContext.create(options), loaded = await context.load(source(options.input));
  if (loaded.manifest.kind === 'task') throw new AppError('workspace_git_manifest', 'Fingerprint input must be a pinned base or composition', 409);
  const tree = await captureTree(context, loaded as WorkspaceGitView, 'fingerprint', options.paths);
  if (tree.size > MAX_FILES || structuralConflicts(tree).length) throw new AppError('workspace_git_tree', 'Output tree has excessive or ambiguous file paths', 409);
  const treeOid = context.treeOidFor(tree);
  await context.guard();
  return { treeOid };
});

type CaptureOptions = WorkspaceGitOptions & { taskId: string; executionId: string; paths?: readonly string[]; verifiedTreeOid?: string };

/** Capture raw working files with a private index. No checkout, user index or branch is changed. */
export const captureWorkspaceOutput = gitOperation(async (options: CaptureOptions & { input: WorkspaceGitView; directFile?: { path: string; sha256: string } }): Promise<WorkspaceGitTaskOutput> => {
  taskIdSchema.parse(options.taskId); uuidSchema.parse(options.executionId);
  if (options.paths) { if (options.paths.length > MAX_FILES) throw new AppError('workspace_git_limit', 'Too many snapshot paths', 409); options.paths.forEach(parsePath); }
  const context = await GitContext.create(options), loaded = await context.load(source(options.input));
  if (loaded.manifest.kind === 'task') throw new AppError('workspace_git_manifest', 'Task input must be the pinned base or a verified composition', 409);
  const input = loaded as WorkspaceGitView, base = input.manifest.kind === 'base' ? source(input) : input.manifest.base;
  if (input.manifest.kind === 'composition' && input.manifest.sources.some(item => item.taskId === options.taskId)) throw new AppError('workspace_git_manifest', 'A new task execution cannot consume an earlier output of itself', 409);
  const tree = await captureTree(context, input, 'capture', options.paths);
  if (options.directFile) {
    // A readable file may be ignored by Git. Do not publish a direct result
    // unless the actual snapshot carries exactly the inspected artifact bytes.
    const entry = tree.get(options.directFile.path);
    if (!entry || createHash('sha256').update(await context.require(['cat-file', 'blob', context.oid(entry.oid)])).digest('hex') !== options.directFile.sha256) {
      throw new AppError('direct_delivery_binding', 'The selected file is missing from the final Git tree or differs from the verified artifact', 409);
    }
  }
  const treeOid = await context.writeTree(tree, options.verifiedTreeOid);
  return await context.publish({ version: 1, kind: 'task', workId: input.manifest.workId, revision: input.manifest.revision, base, input: source(input), taskId: options.taskId, executionId: options.executionId, treeOid }) as WorkspaceGitTaskOutput;
});

/** Capture a manually repaired full dependency view, retaining and replacing the exact conflicted leaves. */
export const resolveWorkspaceConflict = gitOperation(async (options: CaptureOptions & { base: WorkspaceGitBase; conflict: WorkspaceGitConflict }): Promise<WorkspaceGitTaskOutput> => {
  taskIdSchema.parse(options.taskId); uuidSchema.parse(options.executionId);
  if (options.paths) { if (options.paths.length > MAX_FILES) throw new AppError('workspace_git_limit', 'Too many repair paths', 409); options.paths.forEach(parsePath); }
  const context = await GitContext.create(options), loaded = await context.load(source(options.base));
  if (loaded.manifest.kind !== 'base') throw new AppError('workspace_git_manifest', 'Repair requires the pinned work base', 409);
  const base = loaded as WorkspaceGitBase, analyzed = await context.validateConflict(base, options.conflict);
  if (analyzed.all.some(task => task.manifest.taskId === options.taskId)) throw new AppError('workspace_git_conflict', 'Repair must have a separate task identity', 409);
  const tree = await captureTree(context, base, 'capture', options.paths);
  await context.validateResolutionTree(base, analyzed.all, tree);
  return await context.publish({ version: 1, kind: 'task', workId: base.manifest.workId, revision: base.manifest.revision, base: source(base), input: source(base), taskId: options.taskId, executionId: options.executionId, resolution: conflictSchema.parse(options.conflict), treeOid: await context.writeTree(tree, options.verifiedTreeOid) }) as WorkspaceGitTaskOutput;
});

/** Only the net change from the pinned tree matters. A later writer can
 * revert an earlier edit; neither the dirty primary nor model claims count. */
function inputChanges(base: Tree, composed: Tree) {
  const changes: WorkspaceInputChange[] = [];
  for (const path of new Set([...base.keys(), ...composed.keys()])) {
    const before = base.get(path), after = composed.get(path);
    if (!sameEntry(before, after)) changes.push({ path, status: !before ? 'A' : !after ? 'D' : 'M' });
  }
  return changes.sort((a, b) => compare(a.path, b.path)).slice(0, 64);
}

/** Compose immutable outputs in dependency/task-ID order, independently of finish order. */
export const composeWorkspaceOutputs = gitOperation(async (options: WorkspaceGitOptions & { base: WorkspaceGitBase; outputs: readonly WorkspaceGitTaskOutput[] }): Promise<WorkspaceGitCompositionResult> => {
  if (options.outputs.length > MAX_SOURCES) throw new AppError('workspace_git_limit', 'Too many composition sources', 409);
  const context = await GitContext.create(options), loadedBase = await context.load(source(options.base));
  if (loadedBase.manifest.kind !== 'base') throw new AppError('workspace_git_manifest', 'Composition requires the pinned work base', 409);
  const base = loadedBase as WorkspaceGitBase, analyzed = await context.analyze(base, options.outputs.map(source));
  if (analyzed.conflict) {
    if (analyzed.prefix.length) await context.saveComposition(base, analyzed.tree, analyzed.prefix);
    await context.guard();
    return { status: 'conflict', conflict: analyzed.conflict };
  }
  // load(base) already validated and cached this tree. No extra Git command,
  // checkout traversal or file-content reads for the next agent's index.
  const changes = inputChanges(await context.tree(base.treeOid), analyzed.tree);
  return { status: 'composed', snapshot: await context.saveComposition(base, analyzed.tree, analyzed.all), changes };
});
