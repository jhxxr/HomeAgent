import { z } from 'zod';
import { normalizePrincipal, type Scope, type Principal } from './protocol.js';

const target = {
  deviceId: z.string().min(1).max(100).optional().describe('Required when more than one authorized device is online'),
  projectId: z.string().min(1).max(64).describe('Project ID from list_devices'),
};
const path = z.string().max(4096).default('.');
const gitTarget = { ...target, repository: z.string().max(4096).default('.').describe('Repository directory relative to the project root; absolute paths require device-wide file access') };
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const launch = {
  executable: z.string().min(1).max(4096), args: z.array(z.string().max(8192)).max(256).default([]),
  cwd: path, timeoutMs: z.number().int().min(100).max(86400000).default(3600000),
  environment: z.string().min(1).max(64).optional().describe('Administrator-configured environment profile name; values are delivered by the Server'),
  idempotencyKey: z.string().min(8).max(128).optional().describe('Reuse the same key and identical arguments after an uncertain response; retained for 48 hours'),
};
const change = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), path: z.string().min(1).max(4096), content: z.string().max(262144) }).strict(),
  z.object({ operation: z.literal('replace'), path: z.string().min(1).max(4096), expectedSha256: sha, content: z.string().max(262144) }).strict(),
  z.object({ operation: z.literal('delete'), path: z.string().min(1).max(4096), expectedSha256: sha }).strict(),
  z.object({ operation: z.literal('edit'), path: z.string().min(1).max(4096), expectedSha256: sha, edits: z.array(z.object({ oldText: z.string().min(1).max(131072), newText: z.string().max(131072) }).strict()).min(1).max(100) }).strict(),
]);
export type FileChange = z.infer<typeof change>;
const schemas = {
  get_project_context: z.object({ ...target, includeInstructions: z.boolean().default(true) }).strict(),
  save_project_note: z.object({ ...target, text: z.string().max(8192) }).strict(),
  read_files: z.object({ ...target, files: z.array(z.object({ path: z.string().min(1).max(4096), startLine: z.number().int().min(1).default(1), endLine: z.number().int().min(1).optional(), expectedSha256: sha.optional() }).strict()).min(1).max(16), maxBytes: z.number().int().min(1024).max(262144).default(131072) }).strict(),
  edit_files: z.object({ ...target, changes: z.array(change).min(1).max(32), dryRun: z.boolean().default(false) }).strict(),
  apply_unified_diff: z.object({ ...target, diff: z.string().min(1).max(262144), expectedSha256: z.record(z.string(), sha.nullable()), dryRun: z.boolean().default(false), fuzz: z.number().int().min(0).max(200).default(20).describe('Maximum line offset for relocating hunks whose @@ line numbers are slightly off; 0 requires exact line numbers'), ignoreWhitespace: z.boolean().default(false).describe('Allow matching hunk context when only leading/trailing horizontal whitespace differs') }).strict(),
  get_edit_transactions: z.object({ ...target }).strict(),
  recover_edit_transaction: z.object({ ...target, transactionId: z.string().uuid() }).strict(),
  list_directory: z.object({ ...target, path, offset: z.number().int().min(0).max(100000).default(0), limit: z.number().int().min(1).max(1000).default(200) }).strict(),
  read_file: z.object({ ...target, path, offset: z.number().int().min(0).default(0), length: z.number().int().min(1).max(131072).default(65536), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  write_file: z.object({ ...target, path, content: z.string().max(262144), append: z.boolean().default(false), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() }).strict(),
  create_directory: z.object({ ...target, path }).strict(),
  move_file: z.object({ ...target, source: path, destination: path }).strict(),
  search_files: z.object({ ...target, path, query: z.string().min(1).max(512), content: z.boolean().default(false), caseSensitive: z.boolean().default(false), limit: z.number().int().min(1).max(500).default(100), include: z.array(z.string().max(512)).max(20).default([]), exclude: z.array(z.string().max(512)).max(20).default([]), contextLines: z.number().int().min(0).max(5).default(0), respectGitIgnore: z.boolean().default(true) }).strict(),
  edit_block: z.object({ ...target, path, oldText: z.string().min(1).max(131072), newText: z.string().max(131072), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  get_file_info: z.object({ ...target, path }).strict(),
  start_process: z.object({ ...target, ...launch }).strict(),
  run_command: z.object({ ...target, ...launch, waitMs: z.number().int().min(0).max(20000).default(1500), length: z.number().int().min(1).max(65536).default(32768) }).strict(),
  wait_process: z.object({ ...target, processId: z.string().uuid(), waitMs: z.number().int().min(0).max(20000).default(10000), until: z.enum(['output', 'finished']).default('finished'), cursor: z.number().int().min(0).optional(), length: z.number().int().min(1).max(65536).default(32768) }).strict(),
  tail_process_output: z.object({ ...target, processId: z.string().uuid(), cursor: z.number().int().min(0).optional(), length: z.number().int().min(1).max(65536).default(32768) }).strict(),
  read_process_output: z.object({ ...target, processId: z.string().uuid(), cursor: z.number().int().min(0).default(0), length: z.number().int().min(1).max(131072).default(65536) }).strict(),
  write_process_input: z.object({ ...target, processId: z.string().uuid(), input: z.string().max(65536), close: z.boolean().default(false) }).strict(),
  list_processes: z.object({ ...target }).strict(),
  stop_process: z.object({ ...target, processId: z.string().uuid() }).strict(),
  start_shell: z.object({ ...target, shell: z.string().min(1).max(4096).optional().describe('Shell executable or command alias; defaults to a permitted project shell or platform shell'), cwd: path, timeoutMs: z.number().int().min(100).max(86400000).default(3600000), environment: z.string().min(1).max(64).optional().describe('Administrator-configured environment profile name') }).strict(),
  run_shell: z.object({ ...target, sessionId: z.string().uuid().optional().describe('Existing shell session ID; if omitted, reuses an idle session or starts a new one'), command: z.string().min(1).max(65536), shell: z.string().min(1).max(4096).optional(), cwd: path, timeoutMs: z.number().int().min(100).max(86400000).default(3600000), environment: z.string().min(1).max(64).optional(), waitMs: z.number().int().min(100).max(20000).default(20000) }).strict(),
  list_shells: z.object({ ...target }).strict(),
  stop_shell: z.object({ ...target, sessionId: z.string().uuid() }).strict(),
  lsp_document_symbols: z.object({ ...target, path: z.string().min(1).max(4096) }).strict(),
  lsp_workspace_symbols: z.object({ ...target, path, query: z.string().min(1).max(256).optional(), kind: z.enum(['class', 'interface', 'type', 'enum', 'function', 'method', 'property', 'constant', 'variable', 'struct', 'trait', 'impl', 'module']).optional(), exportedOnly: z.boolean().default(false), limit: z.number().int().min(1).max(500).default(100), respectGitIgnore: z.boolean().default(true) }).strict(),
  lsp_definition: z.object({ ...target, path: z.string().min(1).max(4096), line: z.number().int().min(1).optional(), column: z.number().int().min(1).optional(), symbol: z.string().min(1).max(256).optional(), respectGitIgnore: z.boolean().default(true) }).strict(),
  lsp_references: z.object({ ...target, path: z.string().min(1).max(4096), line: z.number().int().min(1).optional(), column: z.number().int().min(1).optional(), symbol: z.string().min(1).max(256).optional(), includeDeclaration: z.boolean().default(true), contextLines: z.number().int().min(0).max(5).default(0), limit: z.number().int().min(1).max(500).default(100), respectGitIgnore: z.boolean().default(true) }).strict(),
  lsp_hover: z.object({ ...target, path: z.string().min(1).max(4096), line: z.number().int().min(1).optional(), column: z.number().int().min(1).optional(), symbol: z.string().min(1).max(256).optional(), respectGitIgnore: z.boolean().default(true) }).strict(),
  lsp_diagnostics: z.object({ ...target, path: z.string().max(4096).optional(), limit: z.number().int().min(1).max(500).default(100), respectGitIgnore: z.boolean().default(true), serverExecutable: z.string().min(1).max(4096).optional().describe('Optional permitted stdio LSP server executable or alias'), serverArgs: z.array(z.string().max(4096)).max(64).default([]) }).strict(),
  git_status: z.object({ ...gitTarget }).strict(),
  git_diff: z.object({ ...gitTarget, staged: z.boolean().default(false), path: z.string().max(4096).optional() }).strict(),
  git_log: z.object({ ...gitTarget, limit: z.number().int().min(1).max(100).default(20) }).strict(),
  git_add: z.object({ ...gitTarget, paths: z.array(z.string().min(1).max(4096)).min(1).max(100) }).strict(),
  git_commit: z.object({ ...gitTarget, message: z.string().min(1).max(4096), expectedIndexTree: sha.optional(), expectedHead: sha.nullable().optional(), expectedBranch: z.string().max(200).optional() }).strict(),
  git_commit_paths: z.object({ ...gitTarget, files: z.array(z.object({ path: z.string().min(1).max(4096), expectedSha256: sha.nullable() }).strict()).min(1).max(100), expectedHead: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/), message: z.string().min(1).max(4096) }).strict(),
  git_branches: z.object({ ...gitTarget, approvalIndexTree: z.boolean().optional(), approvalRemote: z.string().min(1).max(128).optional(), approvalPushUrl: z.boolean().optional(), requireLinkedWorktree: z.boolean().optional() }).strict(),
  git_switch_branch: z.object({ ...gitTarget, branch: z.string().min(1).max(200), create: z.boolean().default(false) }).strict(),
  git_fetch: z.object({ ...gitTarget, remote: z.string().min(1).max(128).default('origin'), branch: z.string().min(1).max(200).optional(), expectedRemoteUrlSha256: sha.optional() }).strict(),
  git_pull: z.object({ ...gitTarget, remote: z.string().min(1).max(128).default('origin'), branch: z.string().min(1).max(200).optional(), expectedRemoteUrlSha256: sha.optional(), expectedHead: sha.nullable().optional(), expectedBranch: z.string().max(200).optional() }).strict(),
  git_push: z.object({ ...gitTarget, remote: z.string().min(1).max(128).default('origin'), branch: z.string().min(1).max(200).optional(), expectedRemoteUrlSha256: sha.optional(), expectedHead: sha.nullable().optional(), expectedBranch: z.string().max(200).optional() }).strict(),

};
export type ToolName = keyof typeof schemas;
export const toolSchemas = schemas;
export const submitEventSchema = z.object({ scopeKey: z.string().regex(/^(?:proj|dev):[A-Za-z0-9_.:-]{1,120}$/),
  text: z.string().trim().min(1).max(32768), dedupeKey: z.string().min(1).max(200).optional(), sessionId: z.string().uuid().optional() }).strict();
export const serverToolSchemas = { ...schemas, submit_event: submitEventSchema };
const descriptions: Record<ToolName, string> = {
  get_project_context: 'Inspect project manifests, local instructions, configured commands/aliases/environment names and Git state. Does not execute project scripts or expose environment values.',
  save_project_note: 'Save your bounded project handoff note for the next conversation. Note is tied to this client identity, project and local root; it grants no authority.',
  read_files: 'Read up to 16 UTF-8 files by line range in one bounded call. Returns full-file SHA-256 for revision-fenced edits, per-file errors and nextStartLine.',
  edit_files: 'Preflight a batch of explicit create/replace/exact-edit/delete operations. Existing files require SHA-256. Uses a durable journal and conflict-aware rollback; dryRun previews without writes. Not filesystem snapshot isolation.',
  apply_unified_diff: 'Apply a textual unified diff (---/+++/@@) through the journaled editor. Every path requires its expected SHA-256, or null for creation. Supports bounded fuzzy hunk relocation (fuzz) and optional whitespace tolerance while rejecting ambiguous or stale contexts.',
  get_edit_transactions: 'List your recent edit receipts and unresolved recovery transactions for this project; does not expose backup contents.',
  recover_edit_transaction: 'Recover your interrupted edit batch. Restores only paths still matching transaction after-images; refuses to overwrite external changes.',
  list_directory: 'List a project directory in bounded live pages using nextOffset. Concurrent directory changes can shift entries.',
  read_file: 'Read a UTF-8 file in byte ranges; reuse revision as expectedRevision on continuation to reject changed files. Returns SHA-256 for small files.',
  write_file: 'Write or append UTF-8 text; optional expectedSha256 prevents stale edits.',
  create_directory: 'Create directories inside the selected project.',
  move_file: 'Move a file or directory within one project; refuses overwrite.',
  search_files: 'Search file names or literal text; bounded scan, skips symlinks and .git.',
  edit_block: 'Replace one unique exact text block in a file.',
  get_file_info: 'Inspect file size, modification time and type.',
  start_process: 'Start a tracked subprocess with executable + argv (no shell). Requires a locally allowed executable. Returns processId immediately; poll read_process_output.',
  run_command: 'Run a permitted executable or local alias; wait briefly for completion and return its tail output in one call. Longer commands return a tracked process ID for wait_process. No implicit shell.',
  wait_process: 'Wait up to 20 seconds for output changes or completion, without restarting the job. Returns bounded tail, status and absolute byte cursor; cancellation only stops waiting.',
  tail_process_output: 'Read the rolling last 64 KiB of a job, including errors produced after the initial output cap. Absolute cursors and skippedBytes explicitly report overwritten output.',
  read_process_output: 'Read bounded process output by byte cursor, including completion status.',
  write_process_input: 'Send text to a tracked process stdin, optionally closing it.',
  list_processes: 'List your tracked processes for this project.',
  stop_process: 'Terminate a tracked process and its process tree.',
  start_shell: 'Start a persistent stateful shell session (preserving working directory and shell variables across commands) supervised by the Runner process manager. Requires a permitted shell executable or alias.',
  run_shell: 'Execute a command inside a persistent shell session (or auto-start/reuse one), wait for command completion and return its isolated output, exitCode and updated cwd while keeping the shell alive.',
  list_shells: 'List your persistent shell sessions for this project, including current working directory and ready/running state.',
  stop_shell: 'Terminate a persistent shell session and its supervised process tree.',
  lsp_document_symbols: 'Extract structured symbols (classes, interfaces, functions, methods, types, constants) and module imports from a project source file.',
  lsp_workspace_symbols: 'Search symbol definitions across the project workspace by name and kind, respecting .gitignore and directory policies.',
  lsp_definition: 'Locate the definition of a symbol at a 1-based line/column or by name, resolving local declarations, relative/module imports and workspace exports.',
  lsp_references: 'Find identifier-boundary references to a symbol across the project workspace, distinguishing declarations and imports.',
  lsp_hover: 'Inspect the declaration signature, documentation comment, symbol kind and definition preview for a symbol at a 1-based line/column or by name.',
  lsp_diagnostics: 'Collect syntax, import-resolution and TypeScript/LSP diagnostics for a file or project. Optionally queries a permitted stdio LSP server.',
  git_status: 'Read Git porcelain status.',
  git_diff: 'Read bounded working tree or staged Git diff.',
  git_log: 'Read recent commits.',
  git_add: 'Stage explicitly named project paths.',
  git_commit: 'Commit staged changes; hooks/signing disabled. Requires locally enabled Git writes.',
  git_commit_paths: 'Commit only explicit file snapshots with expected HEAD and SHA-256 checks. Refuses selected paths with pre-existing staged changes and preserves unrelated staged entries. Requires Git writes.',
  git_branches: 'Inspect current branch, exact HEAD and bounded local branch list.',
  git_switch_branch: 'Switch to or create a local branch only in a clean working tree/index. Refuses force switching and does not push.',
  git_fetch: 'Fetch a named configured HTTPS/SSH remote without submodules. Requires owner-enabled Git writes and network access. Use repository to select a nested repository.',
  git_pull: 'Fast-forward a clean repository from a named configured HTTPS/SSH remote; never rebase, merge divergent history or recurse into submodules. Requires Git network access.',
  git_push: 'Push HEAD to one branch on a named configured HTTPS/SSH remote, without force, deletion or tags. Requires the owner to separately enable Git push.',

};
export const toolScopes = {
  get_project_context: 'read', save_project_note: 'write', read_files: 'read', edit_files: 'write',
  apply_unified_diff: 'write', get_edit_transactions: 'read', recover_edit_transaction: 'write',
  list_directory: 'read', read_file: 'read', write_file: 'write', create_directory: 'write',
  move_file: 'write', search_files: 'read', edit_block: 'write', get_file_info: 'read',
  start_process: 'execute', run_command: 'execute', wait_process: 'read', tail_process_output: 'read',
  read_process_output: 'read', write_process_input: 'execute', list_processes: 'read', stop_process: 'execute',
  start_shell: 'execute', run_shell: 'execute', list_shells: 'read', stop_shell: 'execute',
  lsp_document_symbols: 'read', lsp_workspace_symbols: 'read', lsp_definition: 'read',
  lsp_references: 'read', lsp_hover: 'read', lsp_diagnostics: 'read',
  git_status: 'read', git_diff: 'read', git_log: 'read', git_add: 'git', git_commit: 'git',
  git_commit_paths: 'git', git_branches: 'read', git_switch_branch: 'git', git_fetch: 'git',
  git_pull: 'git', git_push: 'git', submit_event: 'write',
} satisfies Record<keyof typeof serverToolSchemas, Scope>;
export function toolScope(name: keyof typeof serverToolSchemas): Scope {
  return toolScopes[name];
}
export function toolVisible(principal: Principal, name: string): boolean {
  const p = normalizePrincipal(principal);
  if (p.tools && !p.tools.includes(name)) return false;
  if (name === 'list_devices') return p.bindingMode !== 'none' && p.scopes.some(scope => ['read', 'write', 'execute', 'git'].includes(scope));
  if (name === 'submit_event') return !p.assist && p.bindingMode !== 'none' && p.scopes.includes('write');
  if (!Object.hasOwn(serverToolSchemas, name)) return false;
  if (!p.scopes.includes(toolScope(name as ToolName))) return false;
  if (p.bindingMode === 'none') return false;
  return true;
}
export const toolDefinitions = Object.entries(serverToolSchemas).map(([name, schema]) => ({
  name, description: name === 'submit_event' ? 'Submit a one-sentence instruction to an administrator-bound runtime scope. Requires a write grant to that exact device/project. Replies may include the original sessionId; optional dedupeKey prevents duplicate delivery. Runs asynchronously on the Server.' : descriptions[name as ToolName],
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
  annotations: { readOnlyHint: ['read', 'calendar:read'].includes(toolScope(name as ToolName)), destructiveHint: !['read', 'calendar:read'].includes(toolScope(name as ToolName)), idempotentHint: false, openWorldHint: ['start_process', 'run_command', 'write_process_input', 'start_shell', 'run_shell', 'git_fetch', 'git_pull', 'git_push'].includes(name) },
}));
