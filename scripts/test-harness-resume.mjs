import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// No runtime imports, CLI discovery, .env loading or credential inspection before
// the explicit --live gate. Importing this module is also side-effect free.
const kinds = ['claude', 'codex', 'pi'];
const temporaryPrefix = 'homeagent-resume-';
const usage = 'node scripts/test-harness-resume.mjs --live --harness <claude|codex|pi> [--harness <kind> ...] [--timeout-ms <1000..600000>] [--runtime <dist|source>]';
const help = [
  'Default and --help send no model requests and do not probe installed CLIs.',
  '--live AND at least one --harness are required; each selected CLI runs two model turns and may incur charges.',
  'Uses existing installed CLI authentication; this script does not read, copy or print credentials or load .env.',
  'Only a new temporary Git project and its registered worktree are used. They are removed afterward.',
  'Native CLI session history remains managed by the CLI in its usual profile; it is never read or removed by this script.',
  'All tool approvals and local bridge actions (including notifications, delegation and follow-ups) are denied.',
  'Requires existing dist output by default; --runtime source uses the already installed tsx. Never builds or installs.',
  'PASS requires completed model replies recalling a random marker, the exact vendor session and the same worktree. Handshakes never count.',
  'stdout is one redacted JSON document. Exit: 0 = pass/help/default, 1 = failed or unavailable, 2 = invalid arguments or missing opt-in.',
];

class AcceptanceFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

function requireCheck(condition, code) {
  if (!condition) throw new AcceptanceFailure(code);
}

export function parseArguments(argv) {
  // --help is deliberately safe even when combined with other arguments.
  if (argv.includes('--help')) return { mode: 'help' };
  if (argv.length === 0) return { mode: 'idle' };
  let live = false;
  let runtime = 'dist';
  let timeoutMs = 120_000;
  const selected = [];
  const single = new Set();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--live') {
      requireCheck(!live, 'duplicate_live');
      live = true;
      continue;
    }
    const equal = argument.indexOf('=');
    const name = equal < 0 ? argument : argument.slice(0, equal);
    requireCheck(['--harness', '--timeout-ms', '--runtime'].includes(name), 'unknown_argument');
    const value = equal < 0 ? argv[++index] : argument.slice(equal + 1);
    requireCheck(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), 'missing_argument_value');
    if (name === '--harness') {
      requireCheck(kinds.includes(value), 'invalid_harness');
      requireCheck(!selected.includes(value), 'duplicate_harness');
      selected.push(value);
    } else {
      requireCheck(!single.has(name), 'duplicate_argument');
      single.add(name);
      if (name === '--runtime') {
        requireCheck(['dist', 'source'].includes(value), 'invalid_runtime');
        runtime = value;
      } else {
        requireCheck(/^\d+$/.test(value) && Number.isSafeInteger(Number(value))
          && Number(value) >= 1000 && Number(value) <= 600_000, 'invalid_timeout');
        timeoutMs = Number(value);
      }
    }
  }
  requireCheck(live, 'explicit_live_required');
  requireCheck(selected.length > 0, 'explicit_harness_required');
  return { mode: 'live', kinds: selected, runtime, timeoutMs };
}

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(left, right) { return path.relative(left, right) === ''; }

async function checkSandbox(sandbox) {
  const stat = await lstat(sandbox.directory, { bigint: true });
  const resolved = await realpath(sandbox.directory);
  requireCheck(stat.isDirectory() && !stat.isSymbolicLink() && samePath(resolved, sandbox.directory)
    && samePath(path.dirname(resolved), sandbox.parent) && inside(sandbox.parent, resolved)
    && path.basename(resolved).startsWith(temporaryPrefix)
    && stat.dev === sandbox.dev && stat.ino === sandbox.ino, 'unsafe_temporary_root');
  return resolved;
}

export async function createSandbox() {
  const parent = await realpath(tmpdir());
  // Do not let a redirected TMP/TEMP place test projects in this checkout.
  const repositoryPath = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  requireCheck(!samePath(parent, repositoryPath) && !inside(repositoryPath, parent), 'temporary_parent_in_repository');
  const directory = await mkdtemp(path.join(parent, temporaryPrefix));
  const stat = await lstat(directory, { bigint: true });
  const sandbox = { parent, directory, dev: stat.dev, ino: stat.ino };
  await checkSandbox(sandbox);
  return sandbox;
}

export async function removeSandbox(sandbox) {
  // Recheck the resolved absolute deletion target, its parent and its identity
  // immediately before recursive removal. Never accept a caller-supplied repo.
  await checkSandbox(sandbox);
  await rm(sandbox.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function loadRuntime(flavor) {
  requireCheck(['dist', 'source'].includes(flavor), 'invalid_runtime');
  const root = new URL(flavor === 'source' ? '../src/runner/harnesses/' : '../dist/runner/harnesses/', import.meta.url);
  const extension = flavor === 'source' ? 'ts' : 'js';
  // Use a plain loader registration: tsImport's namespaced URL suffix would
  // interfere with the adapters' import.meta.url.endsWith('.ts') source check.
  const unregister = flavor === 'source' ? await import('tsx/esm/api').then(({ register }) => register()) : undefined;
  try {
    const [adapters, ipc, worktrees, git, transport] = await Promise.all([
      'index', 'local-ipc', 'worktree-manager', 'local-git', 'harness-process',
    ].map(name => import(new URL(`${name}.${extension}`, root).href)));
    const bridgeScriptPath = fileURLToPath(new URL(`ha-local-bridge.${extension}`, root));
    requireCheck((await lstat(bridgeScriptPath)).isFile(), 'runtime_unavailable');
    return {
      ...adapters, ...ipc, ...worktrees, ...git, ...transport,
      bridgeScriptPath,
      bridgeArgs: flavor === 'source' ? ['--import', import.meta.resolve('tsx'), bridgeScriptPath] : [bridgeScriptPath],
    };
  } finally { await unregister?.(); }
}

function newResult(kind) {
  return {
    kind, status: 'fail', adapterTurnsAttempted: 0, adapterTurnsCompleted: 0,
    toolRequestsDenied: 0, bridgeActionsDenied: 0, toolActivityObserved: 0,
    checks: {
      firstTurnCompleted: false, firstMarkerEchoed: false, secondTurnCompleted: false,
      markerRecalled: false, vendorSessionReused: false, worktreeReused: false,
      temporaryProjectUnchanged: false,
    },
  };
}

const noTools = 'Do not use tools, read or write files, inspect environment or credentials, send notifications, delegate work, or schedule follow-ups.';

/**
 * Dependency injection is only for offline fixtures in tests. This function
 * reports observations, never claims real-model acceptance. Only main's gated
 * installed-CLI path can label its enclosing report as live.
 */
export async function runResumeProbe({ kind, harnessInfo, sandbox, runtime, timeoutMs = 120_000, signal }) {
  const result = newResult(kind);
  let stage = 'prepare_project';
  try {
    requireCheck(kinds.includes(kind) && harnessInfo.kind === kind, 'invalid_harness');
    await checkSandbox(sandbox);
    signal?.throwIfAborted();
    const caseDirectory = path.join(sandbox.directory, kind);
    const projectRoot = path.join(caseDirectory, 'project');
    const stateDir = path.join(caseDirectory, 'runner-state');
    await mkdir(caseDirectory);
    await mkdir(projectRoot);
    const git = async (cwd, args) => {
      requireCheck(inside(sandbox.directory, await realpath(cwd)), 'git_outside_temporary_root');
      return (await runtime.queryHarness({ command: 'git', prefixArgs: runtime.localGitArgs([]) }, args, {
        cwd, env: runtime.localGitEnvironment(), signal, timeoutMs: 10_000, maxBytes: 64 * 1024,
      })).trim();
    };
    // The seed commit is confined to the newly created temporary repository.
    // Ignore user templates, hooks, signing and identity configuration.
    await git(projectRoot, ['init', '--template=', '-b', 'main']);
    await git(projectRoot, ['-c', 'user.name=HomeAgent Resume Fixture', '-c', 'user.email=resume@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', 'Temporary resume fixture']);
    const baselineCommit = await git(projectRoot, ['rev-parse', 'HEAD']);
    const sessionId = randomUUID();
    const worktreeOptions = { projectRoot, stateDir, sessionId, isolated: true, signal };
    const prepared = await runtime.prepareWorktree(worktreeOptions);
    const worktreePath = await realpath(prepared.worktreePath);
    requireCheck(inside(stateDir, worktreePath) && !(await lstat(prepared.worktreePath)).isSymbolicLink(), 'worktree_outside_temporary_state');
    const worktreeIdentity = await lstat(worktreePath, { bigint: true });
    const unchanged = async () => {
      result.checks.temporaryProjectUnchanged = false;
      for (const cwd of [projectRoot, worktreePath]) {
        requireCheck(await git(cwd, ['rev-parse', 'HEAD']) === baselineCommit, 'temporary_project_modified');
        requireCheck(await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching']) === '', 'temporary_project_modified');
      }
      result.checks.temporaryProjectUnchanged = true;
    };
    await unchanged();
    // Never put the marker in a path, environment variable, fixture file,
    // shared-memory summary or the second prompt. Only native history has it.
    const marker = `HA_${randomBytes(8).toString('hex')}`;
    const turn = async (prompt, vendorSessionId) => {
      signal?.throwIfAborted();
      const eventId = randomUUID();
      const scopeKey = `resume-acceptance:${kind}`;
      const initialized = [];
      const wasDeferredRef = { deferred: false };
      const bridge = await runtime.createLocalIpc({ eventId, sessionId, scopeKey, signal, onAction: async () => {
        result.bridgeActionsDenied++;
        return { ok: false, decision: 'deny', message: 'All bridge actions are disabled during resume acceptance.' };
      } });
      try {
        result.adapterTurnsAttempted++;
        const output = await runtime.runHarnessTurn({
          harnessInfo, worktreePath, bridgeScriptPath: runtime.bridgeScriptPath, bridgeArgs: runtime.bridgeArgs,
          ipcPath: bridge.ipcPath, ipcToken: bridge.token, eventId, sessionId, scopeKey,
          ...(vendorSessionId === undefined ? {} : { vendorSessionId }), prompt,
          maxTurns: 2, readOnly: true, timeoutMs, rpcTimeoutMs: Math.min(timeoutMs, 30_000), shutdownGraceMs: 3000,
          signal, wasDeferredRef,
          onInitSession: id => initialized.push(id),
          onProgress: () => { result.toolActivityObserved++; },
          onApprovalGate: async () => { result.toolRequestsDenied++; return 'deny'; },
        });
        requireCheck(output && output.deferred === false && !wasDeferredRef.deferred && typeof output.finalText === 'string', 'turn_not_completed');
        requireCheck(typeof output.vendorSessionId === 'string' && output.vendorSessionId.length > 0
          && Buffer.byteLength(output.vendorSessionId) <= 4096 && !/[\0\r\n]/.test(output.vendorSessionId), 'invalid_vendor_session');
        requireCheck(initialized.length === 1 && initialized[0] === output.vendorSessionId, 'session_initialization_mismatch');
        requireCheck(result.toolRequestsDenied === 0 && result.bridgeActionsDenied === 0 && result.toolActivityObserved === 0, 'unexpected_tool_activity');
        result.adapterTurnsCompleted++;
        return output;
      } finally { await bridge.close(); }
    };

    stage = 'first_turn';
    const first = await turn(`This is a two-turn native conversation memory check. Remember this exact short marker only in this conversation: ${marker}\nReply with exactly the marker and nothing else. A later message will ask for it. ${noTools}`);
    result.checks.firstTurnCompleted = true;
    result.checks.firstMarkerEchoed = first.finalText.trim() === marker;
    requireCheck(result.checks.firstMarkerEchoed, 'first_marker_not_echoed');
    // Refuse a filesystem fallback before attempting to recall conversation history.
    await unchanged();

    stage = 'prepare_resume';
    const resumed = await runtime.prepareWorktree({ ...worktreeOptions, resumePath: worktreePath, branchName: prepared.branchName });
    const resumedPath = await realpath(resumed.worktreePath);
    const resumedIdentity = await lstat(resumed.worktreePath, { bigint: true });
    result.checks.worktreeReused = samePath(resumedPath, worktreePath) && resumed.branchName === prepared.branchName
      && !resumedIdentity.isSymbolicLink() && resumedIdentity.dev === worktreeIdentity.dev && resumedIdentity.ino === worktreeIdentity.ino;
    requireCheck(result.checks.worktreeReused, 'worktree_not_reused');

    stage = 'second_turn';
    // runHarnessTurn returns only after its CLI process has closed. This call
    // therefore launches a fresh CLI, passing just the native session pointer.
    const second = await turn(`Reply with exactly the short marker from my previous message in this conversation and nothing else. If that message is unavailable, reply exactly MEMORY_UNAVAILABLE. ${noTools}`, first.vendorSessionId);
    result.checks.secondTurnCompleted = true;
    result.checks.vendorSessionReused = second.vendorSessionId === first.vendorSessionId;
    requireCheck(result.checks.vendorSessionReused, 'vendor_session_not_reused');
    result.checks.markerRecalled = second.finalText.trim() === marker;
    requireCheck(result.checks.markerRecalled, 'native_memory_not_recalled');
    stage = 'verify_project';
    await unchanged();
    result.status = 'pass';
  } catch (error) {
    // Never return exception messages/stacks, model text, CLI versions, paths,
    // native session IDs, IPC tokens or any inherited environment values.
    result.failure = { stage, code: signal?.aborted ? 'interrupted'
      : error instanceof AcceptanceFailure ? error.code : stage.endsWith('_turn') ? 'adapter_error' : 'local_setup_error' };
  }
  return result;
}

function idleReport(status, code) {
  return { acceptance: 'native-cli-resume', status, live: false, modelPromptsSent: 0,
    realModelResumeVerified: false, ...(code ? { code } : {}), usage, help };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try { options = parseArguments(argv); }
  catch (error) { return { exitCode: 2, report: idleReport('invalid_arguments', error instanceof AcceptanceFailure ? error.code : 'invalid_arguments') }; }
  if (options.mode !== 'live') return { exitCode: 0, report: idleReport(options.mode === 'help' ? 'help' : 'not_run', 'explicit_live_required') };

  const report = { acceptance: 'native-cli-resume', status: 'fail', live: true, runtime: options.runtime,
    realModelResumeVerified: false, adapterTurnsAttempted: 0, adapterTurnsCompleted: 0,
    temporaryDirectoryRemoved: false, results: [] };
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let sandbox;
  let stage = 'load_runtime';
  try {
    const runtime = await loadRuntime(options.runtime);
    stage = 'create_temporary_project';
    sandbox = await createSandbox();
    for (const kind of options.kinds) {
      controller.signal.throwIfAborted();
      stage = 'discover_cli';
      // Probe only selected CLIs. The existing resolver safely handles npm shims.
      const harnessInfo = await runtime.resolveInstalledHarness(kind, { cwd: sandbox.directory, timeoutMs: 5000 });
      if (!harnessInfo) {
        report.results.push({ ...newResult(kind), status: 'unavailable', failure: { stage, code: 'cli_unavailable' } });
        continue;
      }
      stage = 'probe_resume';
      report.results.push(await runResumeProbe({ kind, harnessInfo, sandbox, runtime, timeoutMs: options.timeoutMs, signal: controller.signal }));
    }
    report.status = report.results.length === options.kinds.length && report.results.every(result => result.status === 'pass') ? 'pass' : 'fail';
  } catch {
    report.failure = { stage, code: controller.signal.aborted ? 'interrupted' : stage === 'load_runtime' ? 'runtime_unavailable' : 'local_acceptance_error' };
  } finally {
    if (sandbox) {
      try { await removeSandbox(sandbox); report.temporaryDirectoryRemoved = true; }
      catch { report.status = 'fail'; report.cleanupFailure = 'temporary_cleanup_failed'; }
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  report.adapterTurnsAttempted = report.results.reduce((sum, result) => sum + result.adapterTurnsAttempted, 0);
  report.adapterTurnsCompleted = report.results.reduce((sum, result) => sum + result.adapterTurnsCompleted, 0);
  report.realModelResumeVerified = report.status === 'pass';
  return { exitCode: report.status === 'pass' ? 0 : 1, report };
}

if (process.argv[1] && samePath(fileURLToPath(import.meta.url), path.resolve(process.argv[1]))) {
  const { report, exitCode } = await main();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = exitCode;
}
