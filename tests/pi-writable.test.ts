import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HarnessRuntime } from '../src/runner/harness-runtime.js';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import { piLaunch, runPiTurn } from '../src/runner/harnesses/pi-adapter.js';
import { callPiPermissionIpc, createPiPermissionHandler } from '../src/runner/harnesses/pi-permission-extension.js';
import { listHarnessModels } from '../src/runner/harnesses/resolve-cli.js';
import { harnessEnvironment, validateTurn, type HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import type { RunExecute, RunnerToServerMsg } from '../src/shared/protocol-v2.js';
import { fixture } from './helpers.js';

const harnessInfo = {
  kind: 'pi' as const, executablePath: process.execPath, version: 'test',
  nodeScriptPath: fileURLToPath(new URL('./fixtures/harness-cli.mjs', import.meta.url)),
};
const bashAction = { kind: 'ask_permission', toolName: 'Bash', toolArgs: { command: 'echo hello' }, riskReason: 'Pi requested a shell command.' } as const;

async function setup(t: TestContext, scenario: string, settings: Record<string, unknown> = {}) {
  const f = await fixture();
  t.after(f.cleanup);
  const logPath = path.join(f.directory, 'protocol.json');
  const progress: string[] = [], models: string[] = [];
  const options: HarnessTurnOptions = {
    harnessInfo, worktreePath: f.root, bridgeScriptPath: path.join(f.directory, 'bridge.mjs'),
    ipcPath: path.join(f.directory, 'ipc.sock'), ipcToken: 'x'.repeat(64),
    eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'pi:test',
    prompt: JSON.stringify({ scenario, logPath, ...settings }), maxTurns: 2, readOnly: false,
    timeoutMs: 15000, rpcTimeoutMs: 10000,
    onInitSession() {}, onProgress: text => progress.push(text), onModel: model => models.push(model),
    onApprovalGate: async () => { assert.fail('Pi approvals must use the extension IPC'); }, wasDeferredRef: { deferred: false },
  };
  return { options, progress, models, logPath };
}

test('Pi launch selects native tools and omits unspecified model flags', async t => {
  const { options } = await setup(t, 'normal');
  const read = piLaunch({ ...options, readOnly: true }).args;
  const write = piLaunch(options).args;
  assert.equal(read[read.indexOf('--tools') + 1], 'read');
  assert.equal(write[write.indexOf('--tools') + 1], 'read,bash,edit,write');
  assert.deepEqual(read, write.map((arg, index) => index === write.indexOf('--tools') + 1 ? 'read' : arg));
  for (const flag of ['--model', '--thinking']) assert.ok(!write.includes(flag));
  const selected = piLaunch({ ...options, model: 'share/gpt-6.1-sol', thinking: 'high' }).args;
  assert.deepEqual(selected.slice(selected.indexOf('--model'), selected.indexOf('--model') + 4), ['--model', 'share/gpt-6.1-sol', '--thinking', 'high']);
  for (const model of ['', 'm'.repeat(129), 'model\0', 'model\tname', 'model\nname', 'model\x7f']) {
    assert.throws(() => validateTurn({ ...options, model }, 'pi'), /invalid harness model/i);
  }
  assert.throws(() => validateTurn({ ...options, thinking: 'extreme' }, 'pi'), /invalid harness thinking level/i);
  assert.doesNotThrow(() => validateTurn({ ...options, model: 'm'.repeat(128), thinking: 'max' }, 'pi'));
});

for (const [toolName, input, expected] of [
  ['bash', { command: 'echo hello' }, bashAction],
  ['write', { path: 'src/file.txt', content: '' }, { kind: 'ask_permission', toolName: 'Write', toolArgs: { file_path: 'src/file.txt', content: '' }, riskReason: 'Pi requested a file write.' }],
  ['edit', { path: 'src/file.txt', oldText: 'before', newText: 'after' }, { kind: 'ask_permission', toolName: 'Edit', toolArgs: { file_path: 'src/file.txt', old_string: 'before', new_string: 'after' }, riskReason: 'Pi requested a file write.' }],
] as const) {
  test(`Pi ${toolName} uses the bound approval and blocks deny, defer or IPC failure`, async () => {
    for (const decision of ['allow', 'deny', 'defer'] as const) {
      const calls: unknown[] = [];
      const handler = createPiPermissionHandler({}, async (_env, action) => { calls.push(action); return { ok: true, decision }; });
      const outcome = await handler({ toolName, input });
      assert.deepEqual(calls, [expected]);
      if (decision === 'allow') assert.equal(outcome, undefined);
      else assert.equal(outcome?.block, true);
    }
    const broken = createPiPermissionHandler({}, async () => { throw new Error('IPC unavailable'); });
    assert.equal((await broken({ toolName, input }))?.block, true);
    const unsuccessful = createPiPermissionHandler({}, async () => ({ ok: false, decision: 'allow' }));
    assert.equal((await unsuccessful({ toolName, input }))?.block, true);
  });
}

test('Pi blocks unknown tools and invalid writable input before IPC', async () => {
  let calls = 0;
  const handler = createPiPermissionHandler({}, async () => { calls++; return { ok: true, decision: 'allow' }; });
  assert.deepEqual(await handler({ toolName: 'grep', input: { pattern: 'test' } }), { block: true, reason: 'HomeAgent does not permit this Pi tool.' });
  for (const command of ['', 'x'.repeat(8193), 'echo \0hello', 42]) {
    assert.equal((await handler({ toolName: 'bash', input: { command } }))?.block, true);
  }
  for (const filePath of ['@file', '~/file', 'file:///file', 'dir/a\u00a0b', 'file\nnext']) {
    assert.equal((await handler({ toolName: 'write', input: { path: filePath, content: 'data' } }))?.block, true);
    assert.equal((await handler({ toolName: 'edit', input: { path: filePath, edits: [{ oldText: 'a', newText: 'b' }] } }))?.block, true);
  }
  assert.equal((await handler({ toolName: 'write', input: { path: 'file' } }))?.block, true);
  assert.equal((await handler({ toolName: 'edit', input: { path: 'file', edits: [{ oldText: 'a' }] } }))?.block, true);
  assert.equal(calls, 0);
  assert.equal(await handler({ toolName: 'bash', input: { command: 'x'.repeat(8192) } }), undefined);
  assert.equal(calls, 1);
});

for (const decision of ['allow', 'deny'] as const) {
  test(`Pi writable RPC settles when the extension's IPC decision is ${decision}`, async t => {
    const scenario = decision === 'allow' ? 'pi-writable-ok' : 'pi-writable-denied';
    const { options, progress } = await setup(t, scenario, { checkPermission: true, toolOutput: '文'.repeat(2050) });
    const actions: unknown[] = [];
    const ipc = await createLocalIpc({ ...options, onAction: async action => { actions.push(action); return { ok: true, decision }; } });
    t.after(() => ipc.close());
    const result = await runPiTurn({ ...options, ipcPath: ipc.ipcPath, ipcToken: ipc.token });
    assert.equal(result.deferred, false);
    assert.deepEqual(actions, [bashAction]);
    assert.deepEqual(progress, ['调用工具: bash', ...(decision === 'deny' ? ['工具失败: bash'] : [])]);
    const output = decision === 'allow' ? '文'.repeat(2000) : 'HomeAgent denied or could not verify this shell command.';
    assert.equal(result.finalText, `fixture final ✓\n\n[tool bash] ${output}`);
  });
}

test('Pi native tools omit the permission hook, and a protected resume restores it', async t => {
  const { options, logPath } = await setup(t, 'pi-writable-ok', { checkPermission: true });
  const actions: unknown[] = [];
  const ipc = await createLocalIpc({ ...options, onAction: async action => { actions.push(action); return { ok: true, decision: 'deny' }; } });
  t.after(() => ipc.close());
  const bound = { ...options, ipcPath: ipc.ipcPath, ipcToken: ipc.token };
  const native = await runPiTurn({ ...bound, nativeFullAccess: true });
  assert.equal(native.finalText, 'fixture final ✓\n\n[tool bash] fixture command output');
  assert.deepEqual(actions, []);
  const nativeLog = JSON.parse(await readFile(logPath, 'utf8'));
  assert.equal(nativeLog.args.includes('--extension'), false);
  assert.deepEqual(nativeLog.requests.map((message: any) => message.type), ['get_state', 'prompt']);
  for (const flag of ['--no-extensions', '--no-context-files', '--no-approve', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp']) {
    assert.ok(nativeLog.args.includes(flag), flag);
  }
  const protectedTurn = await runPiTurn({ ...bound, vendorSessionId: native.vendorSessionId });
  assert.equal(protectedTurn.vendorSessionId, native.vendorSessionId);
  assert.equal(protectedTurn.finalText, 'fixture final ✓\n\n[tool bash] HomeAgent denied or could not verify this shell command.');
  assert.deepEqual(actions, [bashAction]);
  const protectedLog = JSON.parse(await readFile(logPath, 'utf8'));
  assert.ok(protectedLog.args.includes('--extension'));
  assert.deepEqual(protectedLog.requests.map((message: any) => message.type), ['get_state', 'get_commands', 'prompt']);
});

test('Pi enforces separate read-only and writable tool allowlists', async t => {
  const { options } = await setup(t, 'pi-writable-ok');
  await assert.rejects(runPiTurn({ ...options, readOnly: true }), /Pi attempted a tool outside its read-only allowlist/);
  for (const nativeFullAccess of [undefined, true]) {
    for (const toolName of ['grep', 'mcp__untrusted__execute', 'extension_tool']) {
      const unknown = await setup(t, 'pi-writable-ok', { toolName });
      await assert.rejects(runPiTurn({ ...unknown.options, nativeFullAccess }), /Pi attempted a tool outside its allowlist/);
    }
  }
});

test('Pi reports the explicitly selected model from its CLI state and message', async t => {
  const { options, models, logPath } = await setup(t, 'pi-model-flag');
  const model = 'share_cc/gpt-6.1-sol', thinking = 'xhigh';
  const result = await runPiTurn({ ...options, eventId: 'mock:pi-model-flag', model, thinking });
  const log = JSON.parse(await readFile(logPath, 'utf8'));
  assert.equal(log.model, model);
  assert.equal(log.thinking, thinking);
  assert.deepEqual(models, [model]);
  assert.equal(result.model, model);
});

test('Runner denies Pi Bash before the Server round-trip when scope execution is not granted', async t => {
  const f = await fixture();
  t.after(f.cleanup);
  await promisify(execFile)('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  const scopeKey = 'pi:test';
  const frame: RunExecute = {
    type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey, projectSlug: 'workspace', harness: 'pi',
    useIsolatedWorktree: false, prompt: 'Inspect the project', maxTurns: 2, readOnly: false, timeoutMs: 15000, maintenance: false,
    principal: { id: `runtime:${scopeKey}`, scopes: ['read', 'git'], unrestrictedExecution: true },
  };
  const project = { ...f.config.projects[0]!, commandMode: 'unrestricted' as const, readOnly: false, allowGitWrite: true, allowGitNetwork: true, allowGitPush: true };
  const messages: RunnerToServerMsg[] = [];
  const runtime = new HarnessRuntime(f.config, () => project, {
    harnesses: [harnessInfo],
    runTurn: async options => {
      const response = await callPiPermissionIpc(harnessEnvironment(options), bashAction);
      assert.deepEqual(response, { ok: true, decision: 'deny' });
      return { vendorSessionId: path.join(f.root, 'pi-session.jsonl'), finalText: 'denied', deferred: false };
    },
  });
  const result = await runtime.execute(frame, message => {
    messages.push(message);
    if (message.type === 'run.bridge_request') runtime.respond({ type: 'run.bridge_response', requestId: message.requestId, ok: true, decision: 'allow' });
  }, new AbortController().signal);
  assert.equal(result.outcome, 'completed', result.error);
  assert.equal(result.finalText, 'denied');
  assert.ok(!messages.some(message => message.type === 'run.bridge_request'));
});

// Captured from Pi 1.8.0 --list-models, with trailing column padding removed.
const PI_MODEL_TABLE = `provider  model                     context  max-out  thinking  images
share     claude-opus-5-5           1M       128K     yes       yes
share     deepseek-v4-flash-0731    1M       384K     yes       no
share     deepseek-v4.1-flash       128K     16.4K    yes       yes
share     deepseek-v4.1-flash-1017  128K     16.4K    yes       yes
share     ernie-5.5-flash-preview   128K     16.4K    no        no
share     glm-5.3                   1M       131.1K   yes       no
share     glm-5.3-flash             1M       131.1K   yes       yes
share     glm-5.4                   1M       131.1K   yes       yes
share     gpt-5.6-luna              1.1M     128K     yes       yes
share     gpt-5.6-terra             1.1M     128K     yes       yes
share     gpt-6-astra               1.1M     128K     yes       yes
share     gpt-6-luna                1.1M     128K     yes       yes
share     gpt-6.1-sol               1.1M     128K     yes       yes
share     gpt-6.2-sol               1.1M     128K     yes       yes
share     grok-4.7                  500K     500K     yes       yes
share     hy4-flash                 128K     16.4K    no        no
share     kimi-k3.1-pro             1.0M     1.0M     yes       yes
share     mimo-v2.6-flash           1.0M     131.1K   yes       yes
share     minimax-m3.1-flash        1M       512K     yes       yes
share     step-5-preview            128K     16.4K    no        no
share_cc  claude-opus-5-5           1M       128K     yes       yes
share_cc  deepseek-v4-flash-0731    1M       384K     yes       no
share_cc  deepseek-v4.1-flash       128K     16.4K    yes       yes
share_cc  deepseek-v4.1-flash-1017  128K     16.4K    yes       yes
share_cc  ernie-5.5-flash-preview   128K     16.4K    no        no
share_cc  glm-5.3-flash             1M       131.1K   yes       yes
share_cc  gpt-6.1-sol               1.1M     128K     yes       yes
share_cc  step-5-preview            128K     16.4K    no        no`;

async function modelFixture(t: TestContext, output: string) {
  const f = await fixture();
  t.after(f.cleanup);
  const probeLog = path.join(f.directory, 'model-probes.jsonl');
  const nodeScriptPath = path.join(f.directory, 'models.mjs');
  await writeFile(nodeScriptPath, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
process.stdout.write(${JSON.stringify(output)});
`);
  return { ...f, probeLog, info: { ...harnessInfo, nodeScriptPath } };
}

test('Pi model probe parses 28 installed models, stripping ANSI and skipping the separator', async t => {
  const output = '\x1b[32m' + PI_MODEL_TABLE.replace('images\n', 'images\x1b[0m\n--------  ------------------------  -------  -------  --------  ------\n');
  const { info, probeLog } = await modelFixture(t, output);
  const models = await listHarnessModels(info, 'pi');
  assert.equal(models.length, 28);
  assert.equal(new Set(models.map(model => model.id)).size, 28);
  assert.deepEqual(models.find(model => model.id === 'share_cc/gpt-6.1-sol'), {
    harness: 'pi', id: 'share_cc/gpt-6.1-sol', label: 'gpt-6.1-sol', thinking: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  });
  assert.deepEqual(models.at(-1), { harness: 'pi', id: 'share_cc/step-5-preview', label: 'step-5-preview' });
  const probe = JSON.parse((await readFile(probeLog, 'utf8')).trim());
  assert.deepEqual(probe.args, ['--list-models']);
  assert.equal(await realpath(probe.cwd), await realpath(tmpdir()));
});

test('Runner caches concurrent model probes and bounds each list to 200 models', async t => {
  const more = Array.from({ length: 180 }, (_, index) => `share  model-${index}  64K  16K  no  no`).join('\n');
  const { config, info, probeLog } = await modelFixture(t, `${PI_MODEL_TABLE}\n${more}`);
  const discover = async () => [info];
  const runtime = () => new HarnessRuntime(config, () => config.projects[0]!, { discover });
  const [left, right] = await Promise.all([runtime().listModels('pi'), runtime().listModels('pi')]);
  assert.equal(left.length, 200);
  assert.deepEqual(left, right);
  assert.deepEqual(await runtime().listModels('codex'), []);
  assert.equal((await readFile(probeLog, 'utf8')).trim().split('\n').length, 1);
});

test('Claude exposes aliases only with --model support; Codex only exposes its default', async t => {
  const { info, probeLog } = await modelFixture(t, 'Options:\r\n  --model <model>  Select model\r\n');
  assert.deepEqual((await listHarnessModels({ ...info, kind: 'claude' }, 'claude')).map(model => model.id), ['default', 'sonnet', 'opus']);
  assert.deepEqual(await listHarnessModels({ ...info, kind: 'codex' }, 'codex'), [{ harness: 'codex', id: 'default', label: 'CLI 默认' }]);
  assert.deepEqual(JSON.parse((await readFile(probeLog, 'utf8')).trim()).args, ['--help']);
  const withoutModel = await modelFixture(t, 'Options:\n  --model-other  Other flag\n');
  assert.deepEqual(await listHarnessModels({ ...withoutModel.info, kind: 'claude' }, 'claude'), [{ harness: 'claude', id: 'default', label: 'CLI 默认' }]);
  assert.deepEqual(await listHarnessModels({ ...info, nodeScriptPath: `${info.nodeScriptPath}.missing.mjs` }, 'pi'), []);
});
