import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { approvalDigest } from '../src/shared/approval-digest.js';
import { runHarnessTurn, type HarnessTurnOptions, type HarnessKind } from '../src/runner/harnesses/index.js';
import { harnessModel } from '../src/runner/harnesses/types.js';
import { failureCategory, usageSnapshot } from '../src/runner/harnesses/turn-usage.js';
import { claudeLaunch } from '../src/runner/harnesses/claude-adapter.js';
import { codexLaunch } from '../src/runner/harnesses/codex-adapter.js';
import { piLaunch } from '../src/runner/harnesses/pi-adapter.js';

const fixture = fileURLToPath(new URL('./fixtures/harness-cli.mjs', import.meta.url));
const kinds: HarnessKind[] = ['claude', 'codex', 'pi'];

test('harnessModel: model strings pass through and surrounding whitespace is trimmed', () => {
  assert.equal(harnessModel('claude-opus-4-6'), 'claude-opus-4-6');
  assert.equal(harnessModel(' \t anthropic/claude-opus-4-6 \t '), 'anthropic/claude-opus-4-6');
});

test('harnessModel: every model and provider field alias is accepted and trimmed', () => {
  for (const modelField of ['id', 'model', 'modelId', 'model_id']) {
    assert.equal(harnessModel({ [modelField]: ' fixture-model ' }), 'fixture-model', modelField);
    for (const providerField of ['provider', 'providerName', 'provider_name']) {
      assert.equal(harnessModel({ [modelField]: ' fixture-model ', [providerField]: ' fixture-provider ' }),
        'fixture-provider/fixture-model', `${modelField}/${providerField}`);
    }
  }
});

test('harnessModel: object aliases follow nullish precedence', () => {
  assert.equal(harnessModel({ id: 'first', model: 'second', modelId: 'third', model_id: 'fourth' }), 'first');
  assert.equal(harnessModel({ id: null, model: 'second', modelId: 'third', model_id: 'fourth' }), 'second');
  assert.equal(harnessModel({ id: undefined, model: null, modelId: 'third', model_id: 'fourth' }), 'third');
  assert.equal(harnessModel({ id: null, model: undefined, modelId: null, model_id: 'fourth' }), 'fourth');
  assert.equal(harnessModel({ model: 'model', provider: 'first', providerName: 'second', provider_name: 'third' }), 'first/model');
  assert.equal(harnessModel({ model: 'model', provider: null, providerName: 'second', provider_name: 'third' }), 'second/model');
  assert.equal(harnessModel({ model: 'model', provider: undefined, providerName: null, provider_name: 'third' }), 'third/model');
  assert.equal(harnessModel({ id: '', model: 'fallback' }), undefined);
  assert.equal(harnessModel({ id: 1, model: 'fallback' }), undefined);
});

test('harnessModel: qualified models do not receive a second provider prefix', () => {
  assert.equal(harnessModel({ model: ' other/model ', provider: ' provider ' }), 'other/model');
  assert.equal(harnessModel({ model: 'nested/model/name', provider: 'provider' }), 'nested/model/name');
});

test('harnessModel: the model limit counts UTF-8 bytes after trimming', () => {
  for (const boundary of ['m'.repeat(256), 'é'.repeat(128)]) {
    assert.equal(harnessModel(` ${boundary} `), boundary);
    assert.equal(harnessModel({ model: boundary }), boundary);
    assert.equal(harnessModel(`${boundary}m`), undefined);
    assert.equal(harnessModel({ model: `${boundary}m` }), undefined);
  }
});

test('harnessModel: empty, non-string and control-character model values are rejected', () => {
  for (const value of ['', ' \t ', undefined, null, false, 42, {}, [], ['model'], { id: 1 }, { model: false }, { modelId: [] }, { model_id: {} }]) {
    assert.equal(harnessModel(value), undefined, JSON.stringify(value));
  }
  for (const control of ['\0', '\r', '\n']) {
    const model = `model${control}name`;
    assert.equal(harnessModel(model), undefined, JSON.stringify(model));
    assert.equal(harnessModel({ model, provider: 'provider' }), undefined, JSON.stringify(model));
  }
});

test('harnessModel: provider prefixes require a nonempty string of at most 64 UTF-8 bytes without NUL, CR or LF', () => {
  for (const provider of ['p'.repeat(64), 'é'.repeat(32)]) {
    assert.equal(harnessModel({ model: 'model', provider: ` ${provider} ` }), `${provider}/model`);
    assert.equal(harnessModel({ model: 'model', provider: `${provider}p` }), 'model');
  }
  for (const provider of ['', ' \t ', 42, false, {}, [], 'bad\0provider', 'bad\rprovider', 'bad\nprovider']) {
    assert.equal(harnessModel({ model: 'model', provider }), 'model', JSON.stringify(provider));
  }
  assert.equal(harnessModel({ model: 'm'.repeat(256), provider: 'p'.repeat(65) }), 'm'.repeat(256));
});

test('harnessModel: the final qualified model must also fit in 256 UTF-8 bytes', () => {
  for (const provider of ['p', 'é']) {
    const model = 'm'.repeat(255 - Buffer.byteLength(provider));
    assert.equal(harnessModel({ model, provider }), `${provider}/${model}`);
    assert.equal(harnessModel({ model: `${model}m`, provider }), undefined);
  }
});

async function setup(kind: HarnessKind, scenario = 'normal', overrides: Partial<HarnessTurnOptions> = {}) {
  // Windows CI TEMP can be an 8.3 alias, so keep the fixture on its canonical path.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'ha-harness-')));
  const logPath = join(directory, 'protocol.json');
  const initialized: string[] = [];
  const progress: string[] = [];
  const models: string[] = [];
  const approvals: Array<{ name: string; args: Record<string, unknown> }> = [];
  const options: HarnessTurnOptions = {
    harnessInfo: { kind, executablePath: process.execPath, nodeScriptPath: fixture, version: 'mock' },
    worktreePath: directory, bridgeScriptPath: join(directory, 'bridge with spaces.mjs'),
    ipcPath: process.platform === 'win32' ? '\\\\.\\pipe\\ha-test-not-connected' : join(directory, 'ipc.sock'),
    ipcToken: 'fixture-private-token', eventId: `mock:${scenario}`, sessionId: 'ha-session', scopeKey: 'fixture:project',
    prompt: JSON.stringify({ scenario, logPath }), maxTurns: 4, readOnly: kind === 'pi',
    // Use the production shutdown grace for EOF, fixture logging and clean exit.
    // Tests whose fixtures deliberately stay alive override it below.
    timeoutMs: 10000, rpcTimeoutMs: 5000,
    onInitSession: id => initialized.push(id), onProgress: text => progress.push(text),
    onModel: model => models.push(model),
    onApprovalGate: async (name, args) => { approvals.push({ name, args }); return 'allow'; },
    wasDeferredRef: { deferred: false }, ...overrides,
  };
  return { directory, logPath, options, initialized, progress, models, approvals,
    log: async () => JSON.parse(await readFile(logPath, 'utf8')),
    dispose: () => rm(directory, { recursive: true, force: true }),
  };
}

async function assertDead(pid: number) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try { process.kill(pid, 0); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH'); return; }
    await delay(20);
  }
  assert.fail(`Owned process ${pid} survived harness cleanup`);
}

test('Codex disables injected MCP registrations with type-correct, non-sensitive placeholders', async t => {
  const f = await setup('codex', 'transport-inventory'); t.after(f.dispose);
  const launch = await codexLaunch(f.options);
  assert.match(launch.args[1]!, /"stdio-extra"=\{enabled=false,command="homeagent-disabled"\}/);
  assert.match(launch.args[1]!, /"remote-extra"=\{enabled=false,url="http:\/\/127\.0\.0\.1:1\/disabled"\}/);
  assert.doesNotMatch(launch.args[1]!, /private\.invalid|sensitive-command/);
  assert.equal(launch.args[1]!.match(/enabled=true/g)?.length, 1);
});

test('usage diagnostics omit invalid data and errors never forward provider details', () => {
  for (const value of [null, {}, { inputTokens: -1, outputTokens: 1 }, { inputTokens: 1, cachedInputTokens: 2, outputTokens: 0 },
    { inputTokens: 1, outputTokens: Infinity }, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 2 }]) {
    assert.equal(usageSnapshot('codex', value), undefined);
  }
  assert.deepEqual(usageSnapshot('pi', { input: 3, output: 1 }, NaN), { inputTokens: 3, outputTokens: 1 });
  assert.equal(failureCategory('401', 'never expose this'), 'authentication');
  assert.equal(failureCategory('rate_limit'), 'quota');
  assert.equal(failureCategory(429), 'quota');
  assert.equal(failureCategory('token_expired'), 'authentication');
  assert.equal(failureCategory('getaddrinfo EAI_AGAIN'), 'network');
  assert.equal(failureCategory('model_not_found'), 'model_unavailable');
  assert.equal(failureCategory('error_max_turns'), 'turn_limit');
  assert.equal(failureCategory('Connection failed'), 'network');
  assert.equal(failureCategory('private detail'), 'provider_error');
});

test('Claude safe user login is isolated from the normal MCP transport and never grants a shell or native access', async t => {
  const f = await setup('claude', 'normal', { claudeSafeUserSettings: true });
  t.after(f.dispose);
  const { args, env } = claudeLaunch(f.options);
  assert.ok(args.includes('--safe-mode'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Edit,Write');
  assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!), { mcpServers: {} });
  assert.ok(!Object.keys(env).some(key => /^(HA_|HOMEAGENT_)/i.test(key)));
  assert.equal(args.includes('--allowedTools'), false);
  assert.throws(() => claudeLaunch({ ...f.options, nativeFullAccess: true }), /native access/);
  const ordinary = claudeLaunch({ ...f.options, claudeSafeUserSettings: false });
  assert.equal(ordinary.args[ordinary.args.indexOf('--setting-sources') + 1], '');
  assert.equal(ordinary.args[ordinary.args.indexOf('--permission-prompt-tool') + 1], 'mcp__ha_bridge__ha_permission_gate');
});

for (const kind of kinds) {
  test(`${kind}: usage snapshots count cached tokens once and exclude unrelated events`, async t => {
    const snapshots: any[] = [];
    const state = await setup(kind, 'usage', { onUsage: value => snapshots.push(value) });
    t.after(state.dispose);
    await runHarnessTurn(state.options);
    assert.equal(snapshots.length, kind === 'codex' ? 2 : 1);
    assert.equal(snapshots.at(-1).inputTokens, 25); assert.equal(snapshots.at(-1).outputTokens, 5);
    assert.equal(snapshots.at(-1).estimatedUsd, kind === 'codex' ? undefined : kind === 'claude' ? 0.012 : 0.02);
    if (kind === 'codex') {
      snapshots.length = 0;
      await runHarnessTurn({ ...state.options, vendorSessionId: 'codex-thread-1' });
      assert.equal(snapshots.length, 0, 'resumed thread totals must not be attributed to this turn');
    }
  });
  test(`${kind}: a real Node child streams a turn and receives the bound IPC context`, async () => {
    const state = await setup(kind);
    try {
      const result = await runHarnessTurn(state.options);
      assert.equal(result.finalText, 'fixture final ✓');
      assert.equal(result.deferred, false);
      assert.equal(result.model, undefined);
      assert.deepEqual(state.models, []);
      assert.equal(state.initialized.length, 1);
      assert.equal(result.vendorSessionId, state.initialized[0]);
      if (kind !== 'codex') assert.ok(state.progress.some(text => text.includes('Read') || text.includes('read')));
      const log = await state.log();
      assert.deepEqual(log.env, {
        HA_RUNNER_IPC_PATH: state.options.ipcPath, HA_RUNNER_IPC_TOKEN: state.options.ipcToken,
        HA_EVENT_ID: state.options.eventId, HA_SESSION_ID: state.options.sessionId, HA_SCOPE_KEY: state.options.scopeKey,
      });
      await assertDead(log.pid);
      if (kind === 'claude') {
        assert.ok(log.args.includes('--print'));
        assert.ok(log.args.includes('--strict-mcp-config'));
        assert.equal(log.args[log.args.indexOf('--permission-prompt-tool') + 1], 'mcp__ha_bridge__ha_permission_gate');
        assert.equal(log.args[log.args.indexOf('--permission-mode') + 1], 'manual');
        assert.equal(log.resumeInterruptedTurn, '1');
        assert.ok(!log.args[log.args.indexOf('--allowedTools') + 1].includes('Read'));
        assert.ok(JSON.parse(log.args[log.args.indexOf('--settings') + 1]).permissions.ask.includes('Read'));
        assert.ok(!log.args.includes('--dangerously-skip-permissions'));
        const config = JSON.parse(log.args[log.args.indexOf('--mcp-config') + 1]);
        assert.equal(config.mcpServers.ha_bridge.command, process.execPath);
        assert.equal(config.mcpServers.ha_bridge.env.HA_RUNNER_IPC_TOKEN, state.options.ipcToken);
      } else if (kind === 'codex') {
        assert.ok(log.args.some((arg: string) => arg.includes('"unrelated"={enabled=false}')));
        assert.deepEqual(log.requests.slice(0, 4).map((message: any) => message.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
        assert.equal(log.requests[0].params.capabilities.requiredHumanApproval, true);
        assert.equal(log.requests[2].params.sandbox, 'read-only');
        assert.equal(log.requests[3].params.approvalPolicy, 'untrusted');
        assert.deepEqual(log.requests[3].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
      } else {
        for (const arg of ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates']) assert.ok(log.args.includes(arg));
        assert.ok(!log.args.includes('--offline'));
        assert.equal(log.args[log.args.indexOf('--tools') + 1], 'read');
        assert.ok(!log.args.includes('--no-ui'));
        assert.ok(log.args.includes('--session-id'));
        assert.ok(log.args.includes('--no-approve'));
        assert.ok(log.args.includes('--no-context-files'));
        assert.ok(log.args.includes('--extension'));
        assert.deepEqual(log.requests.slice(0, 3).map((message: any) => message.type), ['get_state', 'get_commands', 'prompt']);
      }
    } finally { await state.dispose(); }
  });

  test(`${kind}: native full access requires an exact boolean and cannot mix with read-only`, async () => {
    const state = await setup(kind, 'normal', { readOnly: false });
    const launch = () => kind === 'claude' ? claudeLaunch(state.options) : kind === 'pi' ? piLaunch(state.options) : codexLaunch(state.options);
    try {
      for (const invalid of ['true', 'false', 1, 0, null, {}, []]) {
        state.options.nativeFullAccess = invalid as boolean;
        await assert.rejects(runHarnessTurn(state.options), /Invalid harness native full-access flag/);
        await assert.rejects(async () => launch(), /Invalid harness native full-access flag/);
      }
      state.options.nativeFullAccess = true;
      state.options.readOnly = true;
      await assert.rejects(runHarnessTurn(state.options), /cannot be combined with read-only/);
      await assert.rejects(async () => launch(), /cannot be combined with read-only/);
      await assert.rejects(readFile(state.logPath), { code: 'ENOENT' });
    } finally { await state.dispose(); }
  });

  test(`${kind}: prompt and model text cannot enable native access`, async () => {
    for (const nativeFullAccess of [undefined, false]) {
      const state = await setup(kind, 'normal', { nativeFullAccess, model: 'danger-full-access', readOnly: false });
      state.options.prompt = JSON.stringify({ scenario: 'normal', logPath: state.logPath, nativeFullAccess: true, access: 'native_full', permissionMode: 'bypassPermissions' });
      try {
        await runHarnessTurn(state.options);
        const log = await state.log();
        if (kind === 'claude') {
          assert.equal(log.args[log.args.indexOf('--permission-mode') + 1], 'manual');
          assert.equal(log.args[log.args.indexOf('--permission-prompt-tool') + 1], 'mcp__ha_bridge__ha_permission_gate');
          assert.deepEqual(JSON.parse(log.args[log.args.indexOf('--settings') + 1]).permissions.ask, ['Read', 'Bash', 'Edit', 'Write']);
        } else if (kind === 'codex') {
          assert.equal(log.requests[2].params.approvalPolicy, 'untrusted');
          assert.equal(log.requests[2].params.sandbox, 'read-only');
          assert.equal(log.requests[3].params.approvalPolicy, 'untrusted');
          assert.deepEqual(log.requests[3].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
        } else {
          assert.ok(log.args.includes('--extension'));
          assert.deepEqual(log.requests.slice(0, 3).map((message: any) => message.type), ['get_state', 'get_commands', 'prompt']);
        }
      } finally { await state.dispose(); }
    }
  });

  test(`${kind}: an explicit native turn uses native policy with the supervised IPC context`, async () => {
    const state = await setup(kind, 'normal', { nativeFullAccess: true, readOnly: false });
    const childPidPath = join(state.directory, 'native-grandchild.pid');
    state.options.prompt = JSON.stringify({ scenario: 'normal', logPath: state.logPath, childPidPath });
    try {
      const result = await runHarnessTurn(state.options);
      assert.equal(result.finalText, 'fixture final ✓');
      assert.equal(result.deferred, false);
      assert.deepEqual(state.approvals, []);
      const log = await state.log();
      assert.equal(log.env.HA_RUNNER_IPC_TOKEN, state.options.ipcToken);
      assert.equal(log.env.HA_EVENT_ID, state.options.eventId);
      await assertDead(log.pid);
      await assertDead(Number(await readFile(childPidPath, 'utf8')));
      if (kind === 'claude') {
        const bridgeTools = ['mcp__ha_bridge__ha_set_followup', 'mcp__ha_bridge__ha_delegate_peer', 'mcp__ha_bridge__ha_send_outbox'];
        const bridgeConfig = { mcpServers: { ha_bridge: { command: process.execPath, args: [state.options.bridgeScriptPath], env: log.env } } };
        assert.deepEqual(log.args, [
          '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--max-turns', '4',
          '--permission-mode', 'bypassPermissions', '--setting-sources', '', '--disable-slash-commands', '--no-chrome',
          '--settings', JSON.stringify({ disableAllHooks: true }), '--tools', 'Read,Bash,Edit,Write',
          '--allowedTools', bridgeTools.join(','), '--strict-mcp-config', '--mcp-config', JSON.stringify(bridgeConfig),
        ]);
        assert.equal(log.resumeInterruptedTurn, '1');
      } else if (kind === 'codex') {
        assert.equal(log.args.length, 5);
        assert.equal(log.args[0], '-c');
        assert.deepEqual(log.args.slice(2), ['app-server', '--listen', 'stdio://']);
        assert.ok(log.args[1].startsWith('mcp_servers={"unrelated"={enabled=false},ha_bridge={'));
        assert.ok(log.args[1].includes(`command=${JSON.stringify(process.execPath)},args=${JSON.stringify([state.options.bridgeScriptPath])}`));
        assert.ok(log.args[1].endsWith('enabled=true,enabled_tools=["ha_set_followup","ha_delegate_peer","ha_send_outbox"]}}'));
        assert.deepEqual(log.requests.slice(0, 4).map((message: any) => message.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
        assert.deepEqual(log.requests[2].params, { cwd: state.directory, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access', ephemeral: false });
        assert.deepEqual(log.requests[3].params, {
          threadId: result.vendorSessionId, cwd: state.directory, input: [{ type: 'text', text: state.options.prompt, text_elements: [] }],
          approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' },
        });
      } else {
        assert.deepEqual(log.args, [
          '--mode', 'rpc', '--tools', 'read,bash,edit,write', '--no-extensions', '--no-skills', '--no-prompt-templates',
          '--no-themes', '--no-mcp', '--no-context-files', '--no-approve', '--session-id', state.options.sessionId,
        ]);
        assert.deepEqual(log.requests.slice(0, 2).map((message: any) => message.type), ['get_state', 'prompt']);
      }
    } finally { await state.dispose(); }
  });

  test(`${kind}: resumed native, protected writable and read-only turns set their own policy`, async () => {
    const state = await setup(kind, 'normal', { nativeFullAccess: true, readOnly: false });
    try {
      const native = await runHarnessTurn(state.options);
      state.options.vendorSessionId = native.vendorSessionId;
      for (const [nativeFullAccess, readOnly] of [[true, false], [false, false], [undefined, true]] as const) {
        state.options.nativeFullAccess = nativeFullAccess;
        state.options.readOnly = readOnly;
        const result = await runHarnessTurn(state.options);
        assert.equal(result.vendorSessionId, native.vendorSessionId);
        const log = await state.log();
        await assertDead(log.pid);
        if (kind === 'claude') {
          assert.equal(log.args[log.args.indexOf('--resume') + 1], native.vendorSessionId);
          assert.equal(log.args[log.args.indexOf('--permission-mode') + 1], nativeFullAccess ? 'bypassPermissions' : 'manual');
          assert.equal(log.args.includes('--permission-prompt-tool'), !nativeFullAccess);
          const settings = JSON.parse(log.args[log.args.indexOf('--settings') + 1]);
          assert.equal(settings.disableAllHooks, true);
          assert.deepEqual(settings.permissions?.ask, nativeFullAccess ? undefined : readOnly ? ['Read'] : ['Read', 'Bash', 'Edit', 'Write']);
          assert.equal(log.args[log.args.indexOf('--tools') + 1], readOnly ? 'Read' : 'Read,Bash,Edit,Write');
        } else if (kind === 'codex') {
          assert.deepEqual(log.requests[2], {
            id: 'ha-2', method: 'thread/resume', params: {
              cwd: state.directory, approvalPolicy: nativeFullAccess ? 'never' : 'untrusted', approvalsReviewer: 'user',
              sandbox: nativeFullAccess ? 'danger-full-access' : 'read-only', threadId: native.vendorSessionId, excludeTurns: true,
            },
          });
          assert.deepEqual(log.requests[3].params, {
            threadId: native.vendorSessionId, cwd: state.directory, input: [{ type: 'text', text: state.options.prompt, text_elements: [] }],
            approvalPolicy: nativeFullAccess ? 'never' : 'untrusted', approvalsReviewer: 'user',
            sandboxPolicy: nativeFullAccess ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
          });
          assert.ok(log.args[1].includes('"unrelated"={enabled=false}'));
          assert.ok(log.args[1].includes(`HA_RUNNER_IPC_TOKEN=${JSON.stringify(state.options.ipcToken)}`));
        } else {
          assert.equal(log.args[log.args.indexOf('--session') + 1], native.vendorSessionId);
          assert.equal(log.args.includes('--session-id'), false);
          assert.equal(log.args.includes('--extension'), !nativeFullAccess);
          assert.deepEqual(log.requests.map((message: any) => message.type), nativeFullAccess ? ['get_state', 'prompt'] : ['get_state', 'get_commands', 'prompt']);
          assert.equal(log.args[log.args.indexOf('--tools') + 1], readOnly ? 'read' : 'read,bash,edit,write');
        }
      }
    } finally { await state.dispose(); }
  });

  test(`${kind}: CLI models are returned and reported once across repeated model fields`, async () => {
    for (const scenario of ['model', 'model-message']) {
      const state = await setup(kind, scenario);
      try {
        const result = await runHarnessTurn(state.options);
        assert.equal(result.finalText, 'fixture final ✓', scenario);
        assert.equal(result.model, `${kind}/fixture-model`, scenario);
        assert.deepEqual(state.models, [`${kind}/fixture-model`], scenario);
      } finally { await state.dispose(); }
    }
  });

  test(`${kind}: resume preserves the vendor session and excludes historical text`, async () => {
    const vendorSessionId = kind === 'pi' ? join(tmpdir(), 'existing pi session.jsonl') : `${kind}-existing-session`;
    const state = await setup(kind, 'normal', { vendorSessionId });
    try {
      const result = await runHarnessTurn(state.options);
      assert.equal(result.vendorSessionId, vendorSessionId);
      assert.equal(result.finalText, 'fixture final ✓');
      assert.deepEqual(state.initialized, [vendorSessionId]);
      const log = await state.log();
      if (kind === 'codex') {
        assert.equal(log.requests[2].method, 'thread/resume');
        assert.equal(log.requests[2].params.excludeTurns, true);
      }
      else assert.equal(log.args[log.args.indexOf(kind === 'pi' ? '--session' : '--resume') + 1], vendorSessionId);
    } finally { await state.dispose(); }
  });

  test(`${kind}: malformed JSON, output overflow, early exit and nonzero final exit reject`, async () => {
    for (const [scenario, pattern] of [
      ['bad-json', /invalid JSON/], ['oversize', /exceeds limit/], ['exit', /exited before completing/], ['nonzero-result', /exited unsuccessfully/], ['error-result', /error result|failed|turn error/],
    ] as const) {
      const state = await setup(kind, scenario);
      try {
        await assert.rejects(runHarnessTurn(state.options), pattern, `${kind}/${scenario}`);
        await assertDead((await state.log()).pid);
      } finally { await state.dispose(); }
    }
  });

  test(`${kind}: cancellation reaps an actual grandchild`, async () => {
    const controller = new AbortController();
    const state = await setup(kind, 'hang', { signal: controller.signal, shutdownGraceMs: 100 });
    const childPidPath = join(state.directory, 'grandchild.pid');
    state.options.prompt = JSON.stringify({ scenario: 'hang', logPath: state.logPath, childPidPath });
    // Pi's initialization happens before the prompt, so trigger only after the
    // child has consumed it and written its own record.
    const run = runHarnessTurn(state.options);
    const rejected = assert.rejects(run, { name: 'AbortError' });
    try {
      for (let attempt = 0; attempt < 200; attempt++) {
        try { await readFile(childPidPath); break; } catch { await delay(20); }
      }
      const pid = Number(await readFile(childPidPath, 'utf8'));
      controller.abort();
      await rejected;
      await assertDead(pid);
      await assertDead((await state.log()).pid);
    } finally { controller.abort(); await rejected; await state.dispose(); }
  });

  test(`${kind}: an explicit native turn retains the process deadline and reaps its grandchild`, async () => {
    const state = await setup(kind, 'hang', { nativeFullAccess: true, readOnly: false, timeoutMs: 2000, shutdownGraceMs: 100 });
    const childPidPath = join(state.directory, 'native-grandchild.pid');
    state.options.prompt = JSON.stringify({ scenario: 'hang', logPath: state.logPath, childPidPath });
    try {
      await assert.rejects(runHarnessTurn(state.options), /timed out/);
      await assertDead((await state.log()).pid);
      await assertDead(Number(await readFile(childPidPath, 'utf8')));
    } finally { await state.dispose(); }
  });

  test(`${kind}: pre-aborted signals never launch a CLI`, async () => {
    const state = await setup(kind, 'normal', { signal: AbortSignal.abort() });
    try {
      await assert.rejects(runHarnessTurn(state.options), { name: 'AbortError' });
      await assert.rejects(readFile(state.logPath), { code: 'ENOENT' });
    } finally { await state.dispose(); }
  });

  test(`${kind}: a resumed session cannot silently switch its native ID`, async () => {
    const vendorSessionId = kind === 'pi' ? join(tmpdir(), 'existing-pi-session.jsonl') : `${kind}-existing-session`;
    const state = await setup(kind, 'wrong-session', { vendorSessionId });
    try {
      await assert.rejects(runHarnessTurn(state.options), /resumed a different/);
      assert.deepEqual(state.initialized, []);
    } finally { await state.dispose(); }
  });

  test(`${kind}: completing the parent also reaps a surviving grandchild`, async () => {
    const state = await setup(kind);
    const childPidPath = join(state.directory, 'grandchild.pid');
    state.options.prompt = JSON.stringify({ scenario: 'normal', logPath: state.logPath, childPidPath });
    try {
      assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓');
      await assertDead(Number(await readFile(childPidPath, 'utf8')));
      await assertDead((await state.log()).pid);
    } finally { await state.dispose(); }
  });
}

test('Claude: UTF-8 split across pipe chunks and CRLF JSONL remains intact', async () => {
  const state = await setup('claude', 'split-json');
  try { assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓'); }
  finally { await state.dispose(); }
});

test('Claude: writable tools are absent in read-only mode', async () => {
  const state = await setup('claude', 'normal', { readOnly: true });
  try {
    await runHarnessTurn(state.options);
    const log = await state.log();
    assert.equal(log.args[log.args.indexOf('--tools') + 1], 'Read');
    assert.deepEqual(JSON.parse(log.args[log.args.indexOf('--settings') + 1]).permissions.deny, ['Glob', 'Grep', 'Bash', 'Edit', 'Write']);
  } finally { await state.dispose(); }
});

for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: source bridge loaders and the default JavaScript entry retain all Node arguments`, async () => {
    for (const sourceMode of [false, true]) {
      const state = await setup(kind);
      const bridgeArgs = ['--import', import.meta.resolve('tsx'), join(state.directory, 'bridge with spaces 雪.ts')];
      if (sourceMode) state.options.bridgeArgs = bridgeArgs;
      try {
        await runHarnessTurn(state.options);
        const log = await state.log();
        const expected = sourceMode ? bridgeArgs : [state.options.bridgeScriptPath];
        if (kind === 'claude') {
          const config = JSON.parse(log.args[log.args.indexOf('--mcp-config') + 1]);
          assert.deepEqual(config.mcpServers.ha_bridge.args, expected);
        } else {
          const mcp = log.args.find((value: string) => value.startsWith('mcp_servers='));
          assert.ok(mcp.includes(`args=${JSON.stringify(expected)}`));
        }
      } finally { await state.dispose(); }
    }
  });
}

for (const kind of ['claude', 'codex'] as const) {
  test(`${kind}: allow/deny approvals are answered and defer returns a resumable ID`, async () => {
    for (const decision of ['allow', 'deny', 'defer'] as const) {
      const called: string[] = [];
      const state = await setup(kind, decision === 'deny' ? 'approval-deny' : 'approval', {
        onApprovalGate: async name => { called.push(name); return decision; },
      });
      try {
        const result = await runHarnessTurn(state.options);
        assert.equal(result.deferred, decision === 'defer');
        assert.ok(result.vendorSessionId);
        assert.ok(called.length >= 1);
        const log = await state.log();
        const replies = log.requests.filter((message: any) => kind === 'claude' ? message.type === 'control_response' : message.result?.decision);
        assert.ok(replies.length >= 1);
        if (kind === 'codex') {
          assert.equal(replies[0].id, 77);
          assert.equal(replies[0].result.decision, decision === 'allow' ? 'accept' : decision === 'defer' ? 'cancel' : 'decline');
          if (decision === 'allow') assert.ok(called.includes('item/fileChange/requestApproval'));
        }
      } finally { await state.dispose(); }
    }
  });

  test(`${kind}: native access declines unexpected approvals without calling the normal gate`, async () => {
    for (const scenario of kind === 'codex' ? ['approval', 'missing-file'] : ['approval-deny']) {
      const state = await setup(kind, scenario, { nativeFullAccess: true, readOnly: false });
      try {
        const result = await runHarnessTurn(state.options);
        assert.equal(result.deferred, false);
        assert.deepEqual(state.approvals, []);
        const log = await state.log();
        if (kind === 'codex') {
          const reply = log.requests.find((message: any) => message.result?.decision);
          assert.deepEqual(reply, { id: scenario === 'approval' ? 77 : 89, result: { decision: 'decline' } });
        } else {
          const reply = log.requests.find((message: any) => message.type === 'control_response');
          assert.equal(reply.response.response.behavior, 'deny');
        }
      } finally { await state.dispose(); }
    }
  });

  test(`${kind}: Runner's deferred approval abort still returns the resumable turn`, async () => {
    const controller = new AbortController();
    const state = await setup(kind, 'approval', { signal: controller.signal });
    state.options.onApprovalGate = async () => {
      state.options.wasDeferredRef.deferred = true;
      queueMicrotask(() => controller.abort(new Error('Action deferred for human approval')));
      return 'defer';
    };
    try {
      const result = await runHarnessTurn(state.options);
      assert.equal(result.deferred, true);
      assert.equal(result.vendorSessionId, state.initialized[0]);
      await assertDead((await state.log()).pid);
    } finally { await state.dispose(); }
  });
}

test('Claude: an MCP bridge defer flag interrupts the owned process', async () => {
  const state = await setup('claude', 'external-defer');
  state.options.onInitSession = () => { state.options.wasDeferredRef.deferred = true; };
  try {
    assert.equal((await runHarnessTurn(state.options)).deferred, true);
    assert.ok((await state.log()).requests.some((message: any) => message.type === 'control_request' && message.request.subtype === 'interrupt'));
  } finally { await state.dispose(); }
});

test('Codex approval gate receives the exact current command and file patch snapshots', async () => {
  const state = await setup('codex', 'approval');
  try {
    const result = await runHarnessTurn(state.options);
    assert.equal(result.finalText, 'fixture final ✓');
    const command = state.approvals.find(item => item.name === 'item/commandExecution/requestApproval')?.args;
    assert.equal(command?.command, 'git push origin fixture-branch');
    assert.equal(command?.cwd, state.directory);
    assert.deepEqual(command?.commandActions, [
      { type: 'unknown', command: 'git push origin fixture-branch' },
      { type: 'search', command: 'rg TODO src/nested', query: 'TODO', path: 'src/nested' },
    ]);
    assert.equal((command?.commandSnapshot as any).itemId, undefined);
    assert.equal((command?.commandSnapshot as any).id, undefined);
    assert.equal((command?.commandSnapshot as any).status, undefined);
    assert.deepEqual((command?.commandSnapshot as any).commandActions, command?.commandActions);
    const resumedCommand = { ...command!, itemId: 'new-command-item', turnId: 'new-turn' };
    assert.equal(approvalDigest('item/commandExecution/requestApproval', command!, state.directory), approvalDigest('item/commandExecution/requestApproval', resumedCommand, state.directory));
    const file = state.approvals.find(item => item.name === 'item/fileChange/requestApproval')?.args;
    assert.equal(file?.path, undefined);
    assert.deepEqual(file?.paths, ['src/nested/file.ts', 'src/other.ts']);
    assert.deepEqual(file?.changes, [
      { path: 'src/nested/file.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
      { path: 'src/other.ts', kind: { type: 'add' }, diff: 'new file\n' },
    ]);
    assert.equal((file?.patchSnapshot as any).itemId, undefined);
    assert.equal((file?.patchSnapshot as any).item.id, undefined);
    assert.deepEqual((file?.patchSnapshot as any).changes, file?.changes);
    const resumedFile = { ...file!, itemId: 'new-file-item', turnId: 'new-turn' };
    assert.equal(approvalDigest('item/fileChange/requestApproval', file!, state.directory), approvalDigest('item/fileChange/requestApproval', resumedFile, state.directory));
  } finally { await state.dispose(); }
});

test('Codex declines approvals whose exact command or current patch snapshot is unavailable', async () => {
  for (const [scenario, expectedGateCalls] of [
    ['missing-command', 0], ['mismatched-command', 0], ['missing-patch', 1], ['missing-file', 0], ['stale-file-item', 0],
    ['outside-patch', 1], ['outside-grant-root', 1], ['outside-command-action', 0], ['invalid-patch-update', 1],
  ] as const) {
    const state = await setup('codex', scenario);
    try {
      const result = await runHarnessTurn(state.options);
      assert.ok(result.finalText === 'fixture final ✓' || result.finalText === 'denied', scenario);
      assert.equal(state.approvals.length, expectedGateCalls, scenario);
      const log = await state.log();
      const denials = log.requests.filter((message: any) => message.result?.decision === 'decline');
      assert.ok(denials.length >= 1, scenario);
    } finally { await state.dispose(); }
  }
});

test('Codex accepts schema-valid omitted move paths and preserves a complete patch across metadata notifications', async () => {
  for (const scenario of ['optional-move-path', 'metadata-after-patch']) {
    const state = await setup('codex', scenario);
    try {
      await runHarnessTurn(state.options);
      const file = state.approvals.find(item => item.name === 'item/fileChange/requestApproval');
      assert.ok(file, scenario);
      assert.deepEqual((file.args.changes as any[])[0].kind, { type: 'update', move_path: null });
    } finally { await state.dispose(); }
  }
});

test('Codex: approval before the turn/start response does not deadlock', async () => {
  const state = await setup('codex', 'approval-before-response');
  try {
    assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓');
    assert.equal(state.approvals.length, 2);
  } finally { await state.dispose(); }
});

test('Codex: RPC errors, unknown server requests, wrong-thread events and tool limits fail closed', async () => {
  for (const [scenario, pattern] of [
    ['initialize-error', /RPC failed/], ['initialize-ambiguous', /RPC failed/], ['rpc-error', /RPC failed/], ['uncorrelated-rpc-error', /uncorrelated error/],
    ['unknown-request', /Unsupported Codex server request/], ['wrong-thread', /different thread/],
    ['wrong-turn-delta', /different turn/], ['wrong-turn-completed', /different turn/], ['wrong-turn-response', /unexpected turn|different turn/],
    ['missing-turn-id', /valid resumable session ID/], ['max-turns', /turn limit/],
  ] as const) {
    const state = await setup('codex', scenario, { maxTurns: 2 });
    try { await assert.rejects(runHarnessTurn(state.options), pattern); }
    finally { await state.dispose(); }
  }
});

test('Codex: text deltas stay with their item and the completed turn can supply the final answer', async () => {
  for (const scenario of ['text-deltas', 'result-only']) {
    const state = await setup('codex', scenario);
    try { assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓', scenario); }
    finally { await state.dispose(); }
  }
});

test('Codex: resume requests metadata without hydrating a history larger than the JSONL limit', async () => {
  const state = await setup('codex', 'large-history', { vendorSessionId: 'codex-existing-session' });
  try {
    assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓');
    assert.equal((await state.log()).requests[2].params.excludeTurns, true);
  } finally { await state.dispose(); }
});

test('Codex: RPC deadlines settle and stop a process that never initializes', async () => {
  const state = await setup('codex', 'initialize-hang', { rpcTimeoutMs: 2000, shutdownGraceMs: 100 });
  try { await assert.rejects(runHarnessTurn(state.options), /RPC timed out/); }
  finally { await state.dispose(); }
});

test('Pi: writable launch passes --tools read,bash,edit,write', async () => {
  const { piLaunch } = await import('../src/runner/harnesses/pi-adapter.js');
  const state = await setup('pi', 'normal', { readOnly: false });
  try {
    const { args } = piLaunch(state.options);
    assert.equal(args[args.indexOf('--tools') + 1], 'read,bash,edit,write');
  } finally { await state.dispose(); }
});

test('Pi: writable tasks spawn with the writable tool allowlist and settle', async () => {
  const state = await setup('pi', 'pi-writable-ok', { readOnly: false });
  try {
    const result = await runHarnessTurn(state.options);
    assert.equal(result.deferred, false);
    assert.equal(result.finalText, 'fixture final ✓\n\n[tool bash] fixture command output');
    const { args } = await state.log();
    assert.equal(args[args.indexOf('--tools') + 1], 'read,bash,edit,write');
  } finally { await state.dispose(); }
});

test('Pi: read-only and writable protected turns require trusted permission-extension proof before prompting', async () => {
  for (const readOnly of [true, false]) {
    for (const scenario of ['pi-missing-extension', 'pi-untrusted-command', 'pi-missing-source', 'pi-wrong-extension', 'pi-relative-extension']) {
      const state = await setup('pi', scenario, { readOnly });
      try {
        await assert.rejects(runHarnessTurn(state.options), /did not load the trusted HomeAgent read-permission extension/, scenario);
        // The fixture only learns this path when a prompt is actually sent.
        await assert.rejects(readFile(state.logPath), { code: 'ENOENT' });
      } finally { await state.dispose(); }
    }
  }
});

test('Pi: a session UUID alone or relative session path cannot become a native resume pointer', async () => {
  for (const scenario of ['pi-missing-session-file', 'pi-relative-session-file']) {
    const state = await setup('pi', scenario);
    try {
      await assert.rejects(runHarnessTurn(state.options), /resumable session (?:ID|file)/, scenario);
      assert.deepEqual(state.initialized, []);
      await assert.rejects(readFile(state.logPath), { code: 'ENOENT' });
    } finally { await state.dispose(); }
  }
});

test('Pi: a prompt consumed by a command finishes without waiting for an agent run', async () => {
  const state = await setup('pi', 'pi-handled');
  try {
    const result = await runHarnessTurn(state.options);
    assert.equal(result.finalText, '');
    assert.equal(result.vendorSessionId, state.initialized[0]);
    assert.equal(result.deferred, false);
  } finally { await state.dispose(); }
});

test('Pi: prompt acceptance and agent_end cannot complete the turn', async () => {
  const state = await setup('pi', 'pi-no-settle', { timeoutMs: 3000 });
  try { await assert.rejects(runHarnessTurn(state.options), /timed out/); }
  finally { await state.dispose(); }
});

test('Pi: provider retry completes only after the final successful agent_settled', async () => {
  const state = await setup('pi', 'pi-retry');
  try { assert.equal((await runHarnessTurn(state.options)).finalText, 'fixture final ✓'); }
  finally { await state.dispose(); }
});

test('Pi: unsuccessful RPCs and attempted writable tools are rejected', async () => {
  for (const [scenario, pattern] of [['rpc-error', /RPC failed/], ['pi-unsafe', /read-only allowlist/], ['pi-extension-error', /turn error/], ['pi-settled-aborted', /failed or was aborted/]] as const) {
    const state = await setup('pi', scenario);
    try { await assert.rejects(runHarnessTurn(state.options), pattern); }
    finally { await state.dispose(); }
  }
});

test('final text is bounded in UTF-8 bytes, including multi-byte characters', async () => {
  const state = await setup('claude', 'large-final');
  try {
    const { finalText } = await runHarnessTurn(state.options);
    assert.ok(Buffer.byteLength(finalText) <= 65536);
    assert.ok(Buffer.byteLength(finalText) > 65000);
    assert.ok(!finalText.includes('\ufffd'));
  } finally { await state.dispose(); }
});
