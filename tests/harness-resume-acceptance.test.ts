import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSandbox, loadRuntime, main, parseArguments, removeSandbox, runResumeProbe } from '../scripts/test-harness-resume.mjs';
import type { HarnessKind, HarnessTurnOptions, HarnessTurnResult } from '../src/runner/harnesses/index.js';

const script = fileURLToPath(new URL('../scripts/test-harness-resume.mjs', import.meta.url));
const harnessKinds: HarnessKind[] = ['claude', 'codex', 'pi'];
const secretCanary = 'fixture-private-value-DO-NOT-REPORT';

test('resume acceptance requires exact opt-in plus an explicit, non-duplicated CLI selection', () => {
  assert.deepEqual(parseArguments([]), { mode: 'idle' });
  assert.deepEqual(parseArguments(['--help', '--live', '--unknown']), { mode: 'help' });
  // Parsing is pure. These cases never execute the live branch.
  for (const kind of harnessKinds) {
    assert.deepEqual(parseArguments(['--live', `--harness=${kind}`]), {
      mode: 'live', kinds: [kind], runtime: 'dist', timeoutMs: 120_000,
    });
  }
  assert.deepEqual(parseArguments(['--harness', 'pi', '--live', '--harness', 'claude', '--runtime=source', '--timeout-ms', '1000']), {
    mode: 'live', kinds: ['pi', 'claude'], runtime: 'source', timeoutMs: 1000,
  });
  for (const argv of [
    ['--live'], ['--harness', 'codex'], ['--live=true', '--harness', 'pi'], ['--live', '--live', '--harness', 'pi'],
    ['--live', '--harness', 'all'], ['--live', '--harness', 'Claude'], ['--live', '--harness', 'pi', '--harness', 'pi'],
    ['--live', '--harness'], ['--live', '--harness', '--runtime', 'source'],
    ['--live', '--harness', 'pi', '--runtime', 'other'], ['--live', '--harness', 'pi', '--project', '.'],
    ...['0', '999', '600001', '1e4', '1000.0', '-1', 'Infinity', secretCanary].map(value => ['--live', '--harness', 'pi', '--timeout-ms', value]),
    ['--live', '--harness', 'pi', '--runtime=source', '--runtime=dist'],
    ['--live', '--harness', 'pi', '--timeout-ms=1000', '--timeout-ms=1000'],
  ]) assert.throws(() => parseArguments(argv), undefined, JSON.stringify(argv));
});

test('default, help and rejected arguments never import a runtime or probe any CLI; stdout is redacted JSON', async () => {
  // A subprocess import hook rejects runtime/child-process imports. This also
  // proves the safe entry points work without dist, tsx or any installed CLI.
  const guard = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.includes('runner/harnesses') || specifier === 'tsx/esm/api' || /^(?:node:)?child_process$/.test(specifier)) throw new Error('UNEXPECTED_RUNTIME_IMPORT');
      return next(specifier, context);
    } });`;
  const preload = `data:text/javascript,${encodeURIComponent(guard)}`;
  for (const [argv, code, status] of [
    [[], 0, 'not_run'], [['--help'], 0, 'help'], [['--help', '--unknown'], 0, 'help'],
    [['--harness', 'codex'], 2, 'invalid_arguments'], [['--runtime', 'source'], 2, 'invalid_arguments'],
    [['--token', secretCanary], 2, 'invalid_arguments'],
  ] as const) {
    const child = spawnSync(process.execPath, ['--import', preload, script, ...argv], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, code);
    assert.equal(child.stderr, '');
    assert.ok(!child.stdout.includes(secretCanary));
    const report = JSON.parse(child.stdout);
    assert.equal(report.status, status);
    assert.equal(report.live, false);
    assert.equal(report.modelPromptsSent, 0);
    assert.equal(report.realModelResumeVerified, false);
    assert.ok(!child.stdout.includes(process.cwd()));
  }
  assert.equal((await main([])).report.status, 'not_run');
  assert.equal((await main(['--help'])).report.modelPromptsSent, 0);
});

// This temporary, dependency-free CLI implements just the protocols consumed by
// the production adapters. Its only "memory" is its own native-history fixture
// outside the Git project. It has no network, model, auth or notification code.
const nativeFixture = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
if (args.includes('mcp') && args.includes('list')) { console.log('[]'); }
else if (args.includes('--version')) { console.log('offline-resume-fixture 1.0.0'); }
else {
  const kind = args.includes('app-server') ? 'codex' : args.includes('--mode') ? 'pi' : 'claude';
  const root = path.dirname(fileURLToPath(import.meta.url));
  const historyFile = path.join(root, kind + '-native-history.json');
  const logFile = path.join(root, 'turns.jsonl');
  let resumed = args.includes('--resume') || args.includes('--session');
  let vendorId = kind === 'pi' ? historyFile : kind + '-' + randomUUID();
  let history;
  function resume(id) {
    history = JSON.parse(readFileSync(historyFile, 'utf8'));
    if (id !== history.id || process.cwd() !== history.cwd) throw new Error('fixture resume mismatch');
    vendorId = id;
    resumed = true;
  }
  if (resumed) resume(args[args.indexOf(kind === 'pi' ? '--session' : '--resume') + 1]);
  const input = createInterface({ input: process.stdin });
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  function answer(prompt) {
    let text;
    if (resumed) text = history.marker;
    else {
      text = prompt.match(/\bHA_[a-f0-9]{16}\b/)?.[0] ?? 'MEMORY_UNAVAILABLE';
      writeFileSync(historyFile, JSON.stringify({ id: vendorId, marker: text, cwd: process.cwd() }));
    }
    appendFileSync(logFile, JSON.stringify({ kind, pid: process.pid, cwd: process.cwd(), resumed, vendorId,
      eventId: process.env.HA_EVENT_ID, sessionId: process.env.HA_SESSION_ID, scopeKey: process.env.HA_SCOPE_KEY, prompt }) + '\n');
    return text;
  }
  input.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (kind === 'claude' && message.type === 'user') {
        const text = answer(message.message.content[0].text);
        send({ type: 'system', subtype: 'init', session_id: vendorId });
        send({ type: 'result', subtype: 'success', session_id: vendorId, result: text });
      } else if (kind === 'codex') {
        if (message.method === 'initialize') send({ id: message.id, result: {} });
        else if (message.method === 'thread/start' || message.method === 'thread/resume') {
          if (message.method === 'thread/resume') {
            if (message.params.excludeTurns !== true) throw new Error('fixture must not replay history');
            resume(message.params.threadId);
          }
          send({ id: message.id, result: { thread: { id: vendorId } } });
        } else if (message.method === 'turn/start') {
          const text = answer(message.params.input[0].text);
          const turnId = randomUUID();
          send({ id: message.id, result: { turn: { id: turnId } } });
          send({ method: 'turn/completed', params: { threadId: vendorId, turn: { id: turnId, status: 'completed', error: null,
            items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text }] } } });
        }
      } else if (kind === 'pi') {
        if (message.type === 'get_state') send({ type: 'response', id: message.id, command: 'get_state', success: true, data: { sessionFile: vendorId } });
        else if (message.type === 'get_commands') send({ type: 'response', id: message.id, command: 'get_commands', success: true, data: { commands: [{
          name: 'ha-read-permission-gate-v1', source: 'extension', sourceInfo: { path: args[args.indexOf('--extension') + 1] },
        }] } });
        else if (message.type === 'prompt') {
          const text = answer(message.message);
          send({ type: 'response', id: message.id, command: 'prompt', success: true, data: { disposition: 'started' } });
          send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
          send({ type: 'agent_settled', aborted: false });
        }
      }
    } catch { process.exit(9); }
  });
  input.once('close', () => process.exit(0));
}
`;

for (const kind of harnessKinds) {
  test(`${kind}: offline native-history fixture runs two separate production adapter processes in one registered Git worktree`, { timeout: 120_000 }, async () => {
    const sandbox = await createSandbox();
    try {
      const fixture = path.join(sandbox.directory, 'installed fixture.mjs');
      await writeFile(fixture, nativeFixture);
      const runtime = await loadRuntime('source');
      assert.equal(runtime.bridgeArgs[0], '--import');
      assert.ok(runtime.bridgeScriptPath.endsWith('ha-local-bridge.ts'));
      const report = await runResumeProbe({ kind, sandbox, runtime, timeoutMs: 10_000,
        harnessInfo: { kind, executablePath: process.execPath, nodeScriptPath: fixture, version: 'offline-fixture' } });
      assert.equal(report.status, 'pass', JSON.stringify(report));
      assert.deepEqual(Object.values(report.checks), Array(7).fill(true));
      assert.equal(report.adapterTurnsAttempted, 2);
      assert.equal(report.adapterTurnsCompleted, 2);
      assert.equal(report.toolRequestsDenied + report.bridgeActionsDenied + report.toolActivityObserved, 0);
      const [first, second, ...extra] = (await readFile(path.join(sandbox.directory, 'turns.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(extra.length, 0);
      assert.notEqual(first.pid, second.pid);
      assert.equal(first.resumed, false);
      assert.equal(second.resumed, true);
      assert.equal(first.vendorId, second.vendorId);
      assert.equal(first.cwd, second.cwd);
      assert.equal(first.sessionId, second.sessionId);
      assert.equal(first.scopeKey, second.scopeKey);
      assert.notEqual(first.eventId, second.eventId);
      assert.ok(first.cwd.startsWith(sandbox.directory + path.sep));
      const marker = first.prompt.match(/\bHA_[a-f0-9]{16}\b/)?.[0];
      assert.ok(marker);
      assert.ok(!second.prompt.includes(marker));
      const encoded = JSON.stringify(report);
      for (const value of [marker, first.vendorId, first.cwd, first.sessionId, first.eventId, sandbox.directory]) assert.ok(!encoded.includes(value));
      assert.equal('realModelResumeVerified' in report, false, 'Offline observations must not claim real model acceptance');
    } finally { await removeSandbox(sandbox); }
    await assert.rejects(lstat(sandbox.directory), { code: 'ENOENT' });
  });
}

type FixtureHook = (options: HarnessTurnOptions, turn: number, marker: string, output: HarnessTurnResult) => Promise<HarnessTurnResult | void>;

async function offlineCase(hook?: FixtureHook, options: { swappedWorktree?: boolean; dirtyAfterFirst?: boolean; bridgeAction?: string; signal?: AbortSignal } = {}) {
  const sandbox = await createSandbox();
  const turns: HarnessTurnOptions[] = [];
  const bridgeHandlers: Array<(action: unknown) => Promise<unknown>> = [];
  const prepared: Record<string, unknown>[] = [];
  let openBridges = 0;
  let marker = '';
  const runtime = {
    bridgeScriptPath: path.join(sandbox.directory, 'unused-fixture-bridge.mjs'),
    localGitArgs: (args: string[]) => args,
    localGitEnvironment: () => ({}),
    queryHarness: async (_spec: unknown, args: string[], context: { cwd: string; signal?: AbortSignal }) => {
      context.signal?.throwIfAborted();
      assert.ok(context.cwd.startsWith(sandbox.directory + path.sep));
      if (args.includes('rev-parse')) return 'fixture-commit';
      if (args.includes('status') && options.dirtyAfterFirst && turns.length) return '?? marker-on-disk.txt';
      return '';
    },
    prepareWorktree: async (input: Record<string, unknown>) => {
      prepared.push(input);
      const worktreePath = path.join(String(input.stateDir), 'worktrees', input.resumePath && options.swappedWorktree ? 'swapped' : 'same');
      await mkdir(worktreePath, { recursive: true });
      return { worktreePath, branchName: 'fixture-branch' };
    },
    createLocalIpc: async ({ onAction }: { onAction: (action: unknown) => Promise<unknown> }) => {
      openBridges++;
      bridgeHandlers.push(onAction);
      return { ipcPath: 'offline-unused-ipc', token: secretCanary, close: async () => { openBridges--; } };
    },
    runHarnessTurn: async (input: HarnessTurnOptions) => {
      turns.push(input);
      if (turns.length === 1) marker = input.prompt.match(/\bHA_[a-f0-9]{16}\b/)![0];
      if (options.bridgeAction) {
        const response = await bridgeHandlers.at(-1)!({ kind: options.bridgeAction });
        assert.equal((response as { ok: boolean }).ok, false);
        assert.equal((response as { decision: string }).decision, 'deny');
      }
      const output = { vendorSessionId: secretCanary, finalText: marker, deferred: false };
      const override = await hook?.(input, turns.length, marker, output);
      input.onInitSession(output.vendorSessionId);
      return override ?? output;
    },
  };
  try {
    const report = await runResumeProbe({ kind: 'codex', sandbox, runtime, signal: options.signal,
      harnessInfo: { kind: 'codex', executablePath: 'offline-unused-cli', version: 'fixture' }, timeoutMs: 4321 });
    assert.equal(openBridges, 0, 'Every success and failure must close its bridge');
    assert.ok(!JSON.stringify(report).includes(secretCanary));
    assert.ok(!JSON.stringify(report).includes(sandbox.directory));
    return { report, turns, prepared, bridgeHandlers, marker };
  } finally { await removeSandbox(sandbox); }
}

test('offline probe carries only the native pointer into round two and binds a fresh bridge to each event', async () => {
  const { report, turns, prepared, bridgeHandlers, marker } = await offlineCase();
  assert.equal(report.status, 'pass');
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.vendorSessionId, undefined);
  assert.equal(turns[1]!.vendorSessionId, secretCanary);
  assert.ok(!turns[1]!.prompt.includes(marker));
  assert.equal(turns[0]!.worktreePath, turns[1]!.worktreePath);
  assert.equal(turns[0]!.sessionId, turns[1]!.sessionId);
  assert.notEqual(turns[0]!.eventId, turns[1]!.eventId);
  assert.equal(prepared[1]!.resumePath, turns[0]!.worktreePath);
  assert.equal(prepared[1]!.branchName, 'fixture-branch');
  for (const turn of turns) {
    assert.equal(turn.readOnly, true);
    assert.equal(turn.maxTurns, 2);
    assert.equal(turn.timeoutMs, 4321);
    assert.equal(turn.rpcTimeoutMs, 4321);
    assert.equal(await turn.onApprovalGate('Read', { file_path: secretCanary }), 'deny');
  }
  for (const action of ['ask_permission', 'send_outbox', 'delegate_peer', 'set_followup']) {
    const response = await bridgeHandlers[0]!({ kind: action });
    assert.equal((response as { ok: boolean }).ok, false);
    assert.equal((response as { decision: string }).decision, 'deny');
  }
});

test('handshake-only, empty, non-exact and deferred replies cannot pass first-round memory acceptance', async () => {
  for (const [finalText, deferred, code] of [
    ['', false, 'first_marker_not_echoed'], ['SDK initialized', false, 'first_marker_not_echoed'],
    ['MEMORY_UNAVAILABLE', false, 'first_marker_not_echoed'], ['', true, 'turn_not_completed'],
  ] as const) {
    const { report, turns } = await offlineCase(async (_options, _turn, _marker, output) => ({ ...output, finalText, deferred }));
    assert.equal(report.status, 'fail');
    assert.equal(report.failure.code, code);
    assert.equal(turns.length, 1);
    assert.equal(report.checks.markerRecalled, false);
  }
});

test('round two must recall the marker exactly and preserve the vendor session, even with a valid handshake', async () => {
  for (const [scenario, code] of [
    ['forgot', 'native_memory_not_recalled'], ['extra-text', 'native_memory_not_recalled'],
    ['different-session', 'vendor_session_not_reused'], ['different-init', 'session_initialization_mismatch'],
  ]) {
    const { report, turns } = await offlineCase(async (options, turn, marker, output) => {
      if (turn === 1) return;
      if (scenario === 'forgot') output.finalText = 'MEMORY_UNAVAILABLE';
      if (scenario === 'extra-text') output.finalText = `The marker was ${marker}`;
      if (scenario === 'different-session') output.vendorSessionId = 'different-fixture-session';
      if (scenario === 'different-init') options.onInitSession('different-fixture-session');
    });
    assert.equal(turns.length, 2);
    assert.equal(report.status, 'fail');
    assert.equal(report.failure.code, code);
  }
});

test('a changed worktree or marker file prevents the second model request', async () => {
  for (const [options, code] of [
    [{ swappedWorktree: true }, 'worktree_not_reused'],
    [{ dirtyAfterFirst: true }, 'temporary_project_modified'],
  ] as const) {
    const { report, turns } = await offlineCase(undefined, options);
    assert.equal(report.status, 'fail');
    assert.equal(report.failure.code, code);
    assert.equal(turns.length, 1);
    assert.equal(report.checks.secondTurnCompleted, false);
  }
});

test('unexpected tools are denied and invalidate acceptance; raw adapter failures are redacted', async () => {
  for (const scenario of ['progress', 'approval', 'throw', 'deferred-ref', 'missing-init']) {
    const { report, turns } = await offlineCase(async (options) => {
      if (scenario === 'progress') options.onProgress(secretCanary);
      if (scenario === 'approval') assert.equal(await options.onApprovalGate('Read', { file_path: secretCanary }), 'deny');
      if (scenario === 'throw') throw new Error(`${secretCanary}: /private/account/config`);
      if (scenario === 'deferred-ref') options.wasDeferredRef.deferred = true;
      if (scenario === 'missing-init') options.onInitSession = () => {};
    });
    assert.equal(report.status, 'fail');
    assert.equal(report.failure.stage, 'first_turn');
    assert.equal(turns.length, 1);
    assert.ok(!JSON.stringify(report).includes('/private/account/config'));
    assert.equal(report.failure.code, scenario === 'throw' ? 'adapter_error' : scenario === 'deferred-ref'
      ? 'turn_not_completed' : scenario === 'missing-init' ? 'session_initialization_mismatch' : 'unexpected_tool_activity');
  }
  const { report, turns } = await offlineCase(undefined, { signal: AbortSignal.abort() });
  assert.equal(turns.length, 0);
  assert.equal(report.failure.code, 'interrupted');
});

test('permission, notification, delegation and follow-up bridge attempts are denied before acceptance can pass', async () => {
  for (const bridgeAction of ['ask_permission', 'send_outbox', 'delegate_peer', 'set_followup']) {
    const { report, turns } = await offlineCase(undefined, { bridgeAction });
    assert.equal(report.status, 'fail');
    assert.equal(report.failure.code, 'unexpected_tool_activity');
    assert.equal(report.bridgeActionsDenied, 1);
    assert.equal(turns.length, 1);
  }
});

test('a temporary-directory environment redirected into the script checkout is rejected before writing', async () => {
  const sandbox = await createSandbox();
  try {
    const redirected = path.join(sandbox.directory, 'existing-project');
    await mkdir(redirected);
    // A .git file also represents an existing linked worktree. Do not read it.
    await writeFile(path.join(redirected, '.git'), 'fixture: must not be opened');
    await mkdir(path.join(redirected, 'scripts'));
    const copiedScript = path.join(redirected, 'scripts', 'test-harness-resume.mjs');
    await copyFile(script, copiedScript);
    const code = `import { createSandbox } from ${JSON.stringify(pathToFileURL(copiedScript).href)};
      try { await createSandbox(); process.exitCode = 1; }
      catch (error) { console.log(error.code); }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, TMP: redirected, TEMP: redirected, TMPDIR: redirected },
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0);
    assert.equal(child.stderr, '');
    assert.equal(child.stdout.trim(), 'temporary_parent_in_repository');
    assert.deepEqual(await readdir(redirected), ['.git', 'scripts']);
  } finally { await removeSandbox(sandbox); }
});

test('recursive cleanup rejects a different temporary directory and an altered root identity', async () => {
  const sandbox = await createSandbox();
  const preserved = await mkdtemp(path.join(await realpath(tmpdir()), 'ha-resume-preserved-'));
  try {
    await writeFile(path.join(preserved, 'keep.txt'), 'preserved');
    await assert.rejects(removeSandbox({ ...sandbox, directory: preserved }), /unsafe_temporary_root/);
    await assert.rejects(removeSandbox({ ...sandbox, ino: sandbox.ino + 1n }), /unsafe_temporary_root/);
    assert.equal(await readFile(path.join(preserved, 'keep.txt'), 'utf8'), 'preserved');
  } finally {
    try { await removeSandbox(sandbox); }
    finally {
      // This independently created target is checked before recursive removal.
      assert.equal(path.dirname(preserved), await realpath(tmpdir()));
      assert.ok(path.basename(preserved).startsWith('ha-resume-preserved-'));
      await rm(preserved, { recursive: true, force: true });
    }
  }
});
