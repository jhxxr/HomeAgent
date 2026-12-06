import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalIpc } from '../src/runner/harnesses/local-ipc.js';
import { piLaunch } from '../src/runner/harnesses/pi-adapter.js';
import {
  createPiReadPermissionHandler,
  callPiPermissionIpc,
  registerPiPermissionExtension,
  type PiPermissionExtensionApi,
} from '../src/runner/harnesses/pi-permission-extension.js';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';

function options(): HarnessTurnOptions {
  return {
    harnessInfo: { kind: 'pi', executablePath: process.execPath, version: 'test' },
    worktreePath: path.join(path.parse(process.cwd()).root, 'untrusted-worktree'),
    bridgeScriptPath: path.join(process.cwd(), 'bridge.mjs'),
    ipcPath: path.join(process.cwd(), 'ipc.sock'), ipcToken: 'x'.repeat(64),
    eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'test:project',
    prompt: 'not sent by these tests', maxTurns: 1, readOnly: true,
    onInitSession() {}, onProgress() {}, onApprovalGate: async () => 'deny',
    wasDeferredRef: { deferred: false },
  };
}

function captureExtension() {
  let command: { name: string; description: string; handler: () => void } | undefined;
  let toolCall: ((event: { toolName?: unknown; input?: unknown }) => Promise<unknown>) | undefined;
  const api: PiPermissionExtensionApi = {
    registerCommand(name, value) { command = { name, ...value }; },
    on(_event, handler) { toolCall = handler; },
  };
  return {
    api,
    command: () => command,
    toolCall: () => {
      assert.ok(toolCall, 'extension must register a tool_call gate');
      return toolCall;
    },
  };
}

test('Pi launches with only native read and an absolute Runner-owned permission extension', () => {
  const turn = options();
  const launch = piLaunch(turn);
  assert.equal(launch.args[launch.args.indexOf('--tools') + 1], 'read');
  for (const flag of ['--no-extensions', '--no-context-files', '--no-approve', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp']) {
    assert.ok(launch.args.includes(flag), `missing ${flag}`);
  }
  for (const name of ['grep', 'find', 'ls']) assert.ok(!launch.args.includes(name));
  const extensionPath = launch.args[launch.args.indexOf('--extension') + 1];
  assert.ok(extensionPath && path.isAbsolute(extensionPath));
  assert.match(extensionPath, /[\\/]src[\\/]runner[\\/]harnesses[\\/]pi-permission-extension\.(?:ts|js)$/);
  assert.ok(!extensionPath.includes('untrusted-worktree'));
  assert.equal(launch.env.HA_EVENT_ID, turn.eventId);
  assert.equal(launch.env.HA_SESSION_ID, turn.sessionId);
  assert.equal(launch.env.HA_SCOPE_KEY, turn.scopeKey);
});

test('Pi extension registers a unique load-proof command and asks local IPC about each read', async t => {
  const eventId = randomUUID();
  const sessionId = randomUUID();
  const scopeKey = 'test:project';
  const actions: unknown[] = [];
  const ipc = await createLocalIpc({
    eventId, sessionId, scopeKey,
    onAction: async action => { actions.push(action); return { ok: true, decision: 'allow' }; },
  });
  t.after(() => ipc.close());
  const env: NodeJS.ProcessEnv = {
    HA_RUNNER_IPC_PATH: ipc.ipcPath, HA_RUNNER_IPC_TOKEN: ipc.token,
    HA_EVENT_ID: eventId, HA_SESSION_ID: sessionId, HA_SCOPE_KEY: scopeKey,
  };
  const extension = captureExtension();
  registerPiPermissionExtension(extension.api, env);

  const command = extension.command();
  assert.equal(command?.name, 'ha-read-permission-gate-v1');
  assert.equal(typeof command?.handler, 'function');
  assert.equal(await extension.toolCall()({ toolName: 'read', input: { path: 'src/private.txt' } }), undefined);
  assert.deepEqual(actions, [{
    kind: 'ask_permission', toolName: 'Read', toolArgs: { file_path: 'src/private.txt' },
    riskReason: 'Pi requested a file read.',
  }]);
});

test('Pi blocks denied, deferred, malformed, unknown, and unverified reads', async () => {
  for (const response of [
    { ok: true, decision: 'deny' }, { ok: true, decision: 'defer' }, { ok: false, decision: 'allow' },
    { ok: true, decision: 'allow', unexpected: true },
  ]) {
    const handler = createPiReadPermissionHandler({}, async () => response as { ok: boolean; decision?: 'allow' | 'deny' | 'defer' });
    assert.deepEqual(await handler({ toolName: 'read', input: { path: 'file.txt' } }), {
      block: true, reason: 'HomeAgent denied or could not verify this file read.',
    });
  }
  const throws = createPiReadPermissionHandler({}, async () => { throw new Error('offline'); });
  assert.deepEqual(await throws({ toolName: 'read', input: { path: 'file.txt' } }), {
    block: true, reason: 'HomeAgent denied or could not verify this file read.',
  });

  let requests = 0;
  const stub = async () => { requests++; return { ok: true, decision: 'allow' as const }; };
  const handler = createPiReadPermissionHandler({}, stub);
  assert.deepEqual(await handler({ toolName: 'grep', input: { pattern: 'x' } }), {
    block: true, reason: 'HomeAgent only permits the native read tool.',
  });
  assert.deepEqual(await handler({ toolName: 'read', input: { path: '' } }), {
    block: true, reason: 'HomeAgent could not verify this file read.',
  });
  assert.equal(requests, 0, 'invalid and unknown calls must not reach IPC');
});

test('Pi blocks before IPC when the bound Runner environment or IPC endpoint is unavailable', async () => {
  const missingEnvironment = createPiReadPermissionHandler({});
  assert.deepEqual(await missingEnvironment({ toolName: 'read', input: { path: 'file.txt' } }), {
    block: true, reason: 'HomeAgent denied or could not verify this file read.',
  });
  const unavailable = createPiReadPermissionHandler({
    HA_RUNNER_IPC_PATH: path.join(process.cwd(), 'missing-ha-ipc.sock'),
    HA_RUNNER_IPC_TOKEN: 'x'.repeat(64), HA_EVENT_ID: randomUUID(),
    HA_SESSION_ID: randomUUID(), HA_SCOPE_KEY: 'test:project',
  });
  assert.deepEqual(await unavailable({ toolName: 'read', input: { path: 'file.txt' } }), {
    block: true, reason: 'HomeAgent denied or could not verify this file read.',
  });
});

test('Pi denies path spellings that the native read tool would expand after Runner policy checks', async () => {
  let requests = 0;
  const handler = createPiReadPermissionHandler({}, async () => { requests++; return { ok: true, decision: 'allow' }; });
  const paths = ['~', '~/private.txt', '~\\private.txt', '@../private.txt', '@~/private.txt', 'file:///private.txt', 'src/non\u00a0literal.txt'];
  if (process.platform === 'win32') paths.push('/c/Users/private.txt', '/mnt/c/Users/private.txt', '/cygdrive/c/Users/private.txt');
  for (const filePath of paths) {
    assert.deepEqual(await handler({ toolName: 'read', input: { path: filePath } }), {
      block: true, reason: 'HomeAgent requires a literal file path for this read.',
    }, filePath);
  }
  assert.equal(requests, 0);
  assert.equal(await handler({ toolName: 'read', input: { path: 'src/literal file.txt' } }), undefined);
  assert.equal(requests, 1);
});

test('Pi permission IPC rejects empty and unterminated responses when the bridge disconnects', async t => {
  for (const reply of ['', '{"ok":true,"decision":"allow"}']) {
    const ipcPath = process.platform === 'win32' ? `\\\\.\\pipe\\ha-pi-eof-${randomUUID()}` : path.join(tmpdir(), `ha-pi-eof-${randomUUID()}.sock`);
    const server = createServer(socket => { socket.once('data', () => socket.end(reply)); });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(ipcPath, resolve); });
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    let timer: NodeJS.Timeout | undefined;
    try {
      await assert.rejects(Promise.race([
        callPiPermissionIpc({
          HA_RUNNER_IPC_PATH: ipcPath, HA_RUNNER_IPC_TOKEN: 'x'.repeat(64),
          HA_EVENT_ID: randomUUID(), HA_SESSION_ID: randomUUID(), HA_SCOPE_KEY: 'test:project',
        }, { kind: 'ask_permission', toolName: 'Read', toolArgs: { file_path: 'file.txt' }, riskReason: 'test read' }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Permission read did not settle after IPC EOF')), 1000); }),
      ]), /bridge closed without a response/);
    } finally { clearTimeout(timer); }
  }
});

test('Pi extension sends the complete prepared edit batch through the bound IPC gate', async t => {
  const { eventId, sessionId, scopeKey } = options();
  const actions: unknown[] = [];
  const ipc = await createLocalIpc({ eventId, sessionId, scopeKey,
    onAction: async action => { actions.push(action); return { ok: true, decision: 'allow' }; },
  });
  t.after(() => ipc.close());
  const extension = captureExtension();
  registerPiPermissionExtension(extension.api, {
    HA_RUNNER_IPC_PATH: ipc.ipcPath, HA_RUNNER_IPC_TOKEN: ipc.token,
    HA_EVENT_ID: eventId, HA_SESSION_ID: sessionId, HA_SCOPE_KEY: scopeKey,
  });
  const filePath = path.join(tmpdir(), 'edit-target.txt');
  assert.equal(await extension.toolCall()({ toolName: 'edit', input: { path: filePath, edits: [
    { oldText: 'first\nline', newText: 'new first' }, { oldText: 'second', newText: '' },
  ] } }), undefined);
  assert.deepEqual(actions, [{ kind: 'ask_permission', toolName: 'Edit', riskReason: 'Pi requested a file write.',
    toolArgs: { file_path: filePath, old_string: JSON.stringify(['first\nline', 'second']), new_string: JSON.stringify(['new first', '']), edit_count: 2 },
  }]);
});

test('Pi blocks a resumed session with a different tool working directory before asking IPC', async () => {
  let gate: Parameters<PiPermissionExtensionApi['on']>[1] | undefined;
  let requests = 0;
  registerPiPermissionExtension({
    registerCommand() {},
    on(_event, handler) { gate = handler; },
  }, {}, async () => { requests++; return { ok: true, decision: 'allow' }; });
  assert.ok(gate);
  const event = { toolName: 'bash', input: { command: 'echo hello' } };
  assert.deepEqual(await gate(event, { cwd: path.join(process.cwd(), 'other-worktree') }), {
    block: true, reason: 'HomeAgent cannot approve a Pi tool outside the bound working directory.',
  });
  assert.equal(requests, 0);
  assert.equal(await gate(event, { cwd: process.cwd() }), undefined);
  assert.equal(requests, 1);
});
