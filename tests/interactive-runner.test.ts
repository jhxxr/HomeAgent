import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import { Agent, countAuthorizedWorkspaces, type AgentInfo } from '../src/runner/agent.js';
import { HarnessRuntime } from '../src/runner/harness-runtime.js';
import { RUNNER_PROTOCOL, VERSION } from '../src/shared/protocol.js';
import { LOCAL_HARNESS_CAPABILITY, LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY, type InstalledHarnessInfo } from '../src/shared/protocol-v2.js';
import { runInteractiveApplication, type InteractiveDependencies } from '../src/runner/interactive.js';
import { saveRunnerSettings } from '../src/runner/config.js';
import { rememberRunnerConfigPath, runnerConfigLocationPath } from '../src/runner/config-location.js';
import { RunnerTui, TuiCancelError, TuiExitError, stripAnsi, type TuiChoice, type RunnerCardInfo, type RunnerState } from '../src/runner/tui.js';
import { fixture, waitFor } from './helpers.js';

class ScriptedUi {
  states: RunnerState[] = [];
  logs: string[] = [];
  screens: string[] = [];
  dialogs: { title: string; choices: TuiChoice[]; description: string[] }[] = [];
  info: Partial<RunnerCardInfo> = {};
  infoUpdates: Partial<RunnerCardInfo>[] = [];
  progressOpen = false;
  started = false;
  stopped = false;
  actions: string[] = [];
  answers: (string | undefined)[] = [];
  selections: (string | undefined)[] = [];
  onWait?: () => void;
  start() { this.started = true; }
  stop() { this.stopped = true; }
  setState(state: RunnerState) { this.states.push(state); }
  updateInfo(info: Partial<RunnerCardInfo>) { this.infoUpdates.push(info); Object.assign(this.info, info); }
  log(text: string) { this.logs.push(text); }
  requestExit() {}
  async waitForAction() {
    assert.ok(!this.progressOpen, 'the overview must not open during progress');
    this.onWait?.(); return this.actions.shift() ?? 'quit';
  }
  async select(title: string, choices: TuiChoice[], description: string[] = []) {
    assert.ok(!this.progressOpen, 'menus must not open during progress');
    this.screens.push(title);
    this.dialogs.push({ title, choices, description });
    const answer = this.selections.shift();
    assert.ok(answer === undefined || choices.some(choice => choice.value === answer), `${title}: unexpected choice ${answer}`);
    return answer;
  }
  async ask(title: string, _value?: string, _description?: string[], validate?: (value: string) => string | undefined) {
    assert.ok(this.started, 'forms must only open after entering the full-screen UI');
    assert.ok(!this.progressOpen, 'forms must not open during progress');
    this.screens.push(title);
    const answer = this.answers.shift();
    if (answer !== undefined) assert.equal(validate?.(answer), undefined);
    return answer;
  }
  showProgress(title: string) {
    assert.ok(this.progressOpen, 'progress updates must belong to an open operation');
    this.screens.push(title);
  }
  async progress<T>(title: string, _description: string[], run: (signal: AbortSignal) => Promise<T>) {
    assert.ok(!this.progressOpen, 'progress operations must not overlap');
    this.progressOpen = true;
    this.showProgress(title);
    try { return await run(new AbortController().signal); }
    finally { this.progressOpen = false; }
  }
  async activity() { return undefined; }
}

async function sessionFixture() {
  const f = await fixture();
  const filename = path.join(f.directory, 'runner.json');
  const home = path.join(f.directory, 'home');
  const ui = new ScriptedUi();
  let starts = 0, closes = 0;
  const identity = { server: f.config.server, deviceId: randomUUID(), token: 'x'.repeat(64) };
  const deps: InteractiveDependencies = {
    home, ui, secureState: async () => {},
    createAgent: (_config, _credential, _log, state) => ({
      start() { starts++; state('connected', identity.deviceId); },
      async close() { closes++; state('stopped'); },
      installedHarnesses: async () => [],
    }),
    pair: async (config, _force, _log, options) => {
      options?.onPairing?.({ verificationUrl: config.server + '/pair/verify?id=demo', code: '1234567890', expires: Date.now() + 600000 });
      const credential = { ...identity, server: config.server };
      await mkdir(config.stateDir, { recursive: true });
      await writeFile(path.join(config.stateDir, 'device.json'), JSON.stringify(credential));
      return credential;
    },
  };
  const saved = { server: f.config.server, name: 'demo', stateDir: f.stateDir };
  const login = async () => {
    await saveRunnerSettings(filename, saved);
    await writeFile(path.join(f.stateDir, 'device.json'), JSON.stringify(identity));
  };
  return { ...f, filename, home, ui, deps, login, saved, stats: () => ({ starts, closes }) };
}

test('a fresh session enters full-screen before login and connects immediately after browser approval', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  f.ui.actions = ['login', 'quit'];
  f.ui.answers = [f.config.server, '我的机器'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(f.ui.states[0], 'unpaired');
  assert.ok(f.ui.screens.includes('等待浏览器批准'));
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
  assert.equal(JSON.parse(await readFile(f.filename, 'utf8')).name, '我的机器');
  assert.deepEqual(JSON.parse(await readFile(runnerConfigLocationPath(f.home), 'utf8')), { config: f.filename });
  assert.ok(f.ui.stopped);
});

test('a paired session starts directly without showing a login form', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
  assert.deepEqual(f.ui.screens, []);
});

test('canceling first-time login leaves no configuration or credential behind', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  f.ui.actions = ['login', 'quit'];
  f.ui.answers = [undefined];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  await assert.rejects(readFile(f.filename), { code: 'ENOENT' });
  assert.deepEqual(f.stats(), { starts: 0, closes: 0 });
});

test('stale remembered paths remain in full-screen until the user selects a configuration', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  await rememberRunnerConfigPath(path.join(f.directory, 'removed.json'), f.home);
  f.ui.actions = ['config', 'quit'];
  f.ui.answers = [f.filename];
  await runInteractiveApplication({}, f.deps);
  assert.ok(f.ui.logs.some(text => text.includes('moved or removed')));
  assert.ok(f.ui.screens.includes('选择配置文件'));
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
});

test('runtime settings are validated, saved and applied by restarting one Runner', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['maxProcesses', 'confirm', 'back'];
  f.ui.answers = ['4'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  const saved = JSON.parse(await readFile(f.filename, 'utf8'));
  assert.equal(saved.maxProcesses, 4);
  assert.ok(!Object.hasOwn(saved, 'projects'));
  assert.deepEqual(f.stats(), { starts: 2, closes: 2 });
});

test('logout only removes the selected local credential after explicit confirmation', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['logout', 'confirm'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  await assert.rejects(readFile(path.join(f.stateDir, 'device.json')), { code: 'ENOENT' });
  assert.ok(await readFile(f.filename));
  assert.equal(f.ui.states.at(-1), 'unpaired');
});

test('a canceled relogin preserves the current credential and resumes the previous connection', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const before = await readFile(path.join(f.stateDir, 'device.json'), 'utf8');
  f.ui.actions = ['login', 'quit'];
  f.ui.answers = [f.config.server, 'demo'];
  f.ui.selections = ['confirm'];
  f.deps.pair = async () => { throw new TuiCancelError('cancel'); };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(await readFile(path.join(f.stateDir, 'device.json'), 'utf8'), before);
  assert.deepEqual(f.stats(), { starts: 2, closes: 2 });
});

test('switching services uses independent credentials and preserves the old device identity', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const before = await readFile(path.join(f.stateDir, 'device.json'), 'utf8');
  f.ui.actions = ['login', 'quit'];
  f.ui.answers = ['https://another.example.com', 'other-device'];
  f.ui.selections = ['confirm'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  const saved = JSON.parse(await readFile(f.filename, 'utf8'));
  assert.equal(saved.server, 'https://another.example.com');
  assert.notEqual(saved.stateDir, f.stateDir);
  assert.equal(await readFile(path.join(f.stateDir, 'device.json'), 'utf8'), before);
  assert.equal(JSON.parse(await readFile(path.join(saved.stateDir, 'device.json'), 'utf8')).server, saved.server);
});

test('enabling autostart closes the foreground Runner before handing over to the service', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['service-install', 'confirm', 'back', 'back'];
  let installed = false;
  f.deps.service = async (_config, filename, uninstall) => {
    assert.equal(filename, f.filename);
    assert.equal(uninstall, false);
    assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
    installed = true;
  };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.ok(installed);
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
});

test('late status callbacks from an old connection cannot overwrite a restarted Runner', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['maxProcesses', 'confirm', 'back'];
  f.ui.answers = ['4'];
  const callbacks: ((state: RunnerState, detail?: string) => void)[] = [];
  f.deps.createAgent = (_config, _credential, _log, onState) => {
    const index = callbacks.push(onState) - 1;
    return {
      start() {
        onState('connected');
        if (index > 0) callbacks[index - 1]!('stopped');
      },
      async close() { onState('stopped'); },
    };
  };
  f.ui.onWait = () => assert.equal(f.ui.states.at(-1), 'connected');
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(callbacks.length, 2);
});

test('canceling an explicit login does not label an existing authenticated device as signed out', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  f.ui.answers = [undefined];
  f.ui.onWait = () => assert.equal(f.ui.states.at(-1), 'stopped');
  await runInteractiveApplication({ config: f.filename, login: true }, f.deps);
  assert.deepEqual(f.stats(), { starts: 0, closes: 0 });
  assert.ok(await readFile(path.join(f.stateDir, 'device.json')));
});

test('offline diagnostics show local settings without starting discovery, pairing or an Agent', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await saveRunnerSettings(f.filename, { ...f.saved, maxProcesses: 3, maxOutputBytes: 2097152, maxJobHistory: 75 });
  const before = await readdir(f.directory, { recursive: true });
  const discovery = t.mock.method(HarnessRuntime.prototype, 'installed', async () => { throw new Error('must not probe'); });
  f.deps.createAgent = () => { throw new Error('must not construct an Agent'); };
  f.deps.pair = async () => { throw new Error('must not pair'); };
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.deepEqual(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')?.description, [
    `版本：${VERSION}`, `Node：${process.version}`, `平台：${process.platform}/${process.arch}`,
    `配置：${f.filename}`, `服务：${f.config.server}`, '设备：demo',
    '并发：3', '输出：2 MiB', '历史：75 条', '引擎：尚未检测',
  ]);
  assert.equal(discovery.mock.callCount(), 0);
  assert.deepEqual(await readdir(f.directory, { recursive: true }), before);
  assert.deepEqual(f.stats(), { starts: 0, closes: 0 });
  assert.deepEqual(f.ui.screens, ['设置', '诊断信息', '设置']);
});

test('diagnostics are reachable with no configuration, Esc returns to the overview and help opens as an overlay', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  const before = await readdir(f.directory, { recursive: true });
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', undefined, undefined];
  await runInteractiveApplication({ config: f.filename, name: '离线设备' }, f.deps);
  const description = f.ui.dialogs.find(dialog => dialog.title === '诊断信息')!.description;
  assert.ok(description.includes('设备：离线设备'));
  assert.ok(description.includes('服务：尚未设置服务地址'));
  assert.ok(description.includes('并发：8'));
  assert.ok(description.includes('输出：8 MiB'));
  assert.ok(description.includes('历史：500 条'));
  assert.ok(description.includes('引擎：尚未检测'));
  assert.deepEqual(f.ui.screens, ['设置', '诊断信息', '设置']);
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled; return this; },
  });
  let screen = '';
  const terminal = new RunnerTui({
    device: '离线设备', server: '尚未设置服务地址', config: f.filename,
    node: process.version, platform: process.platform, arch: process.arch,
  }, {
    input: input as unknown as NodeJS.ReadStream, interactive: true, color: false,
    stream: { columns: 100, rows: 30, write(chunk) { screen = stripAnsi(chunk); } },
  });
  t.after(() => terminal.stop());
  terminal.setState('unpaired');
  terminal.start();
  const action = terminal.waitForAction();
  const overview = screen;
  input.write('?');
  assert.ok(screen.includes('快捷键'), 'help must be rendered as an overlay');
  input.write('?');
  assert.equal(screen, overview, 'closing help must restore the overview');
  input.write('q');
  assert.equal(await action, 'quit', 'help must not resolve the pending action');
  assert.deepEqual(await readdir(f.directory, { recursive: true }), before);
});

test('interactive startup shares installed engine names with the renderer and diagnostics', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const installed: InstalledHarnessInfo[] = [
    { kind: 'claude', executablePath: process.execPath, version: 'test' },
    { kind: 'codex', executablePath: process.execPath, version: 'test' },
  ];
  let discoveries = 0;
  f.deps.createAgent = (_config, _credential, _log, onState, onInfo) => ({
    start() { onState('connected'); onInfo({ workspaces: 2 }); },
    async close() {},
    async installedHarnesses() { discoveries++; return installed; },
  });
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  f.ui.onWait = () => {
    assert.deepEqual(f.ui.info.harnesses, ['claude', 'codex']);
    assert.equal(f.ui.info.workspaces, 2);
  };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(discoveries, 1, 'opening diagnostics must not repeat discovery');
  assert.ok(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')!.description.includes('引擎：claude / codex'));
  assert.ok(f.ui.infoUpdates.some(info => info.workspaces === 2));
});

test('failed discovery leaves the connection usable and diagnostics show a value without logging', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  let discoveries = 0;
  f.deps.createAgent = (_config, _credential, _log, state) => ({
    start() { state('connected'); }, async close() {},
    async installedHarnesses() { discoveries++; throw new Error('probe unavailable'); },
  });
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(discoveries, 1);
  assert.ok(f.ui.states.includes('connected'));
  assert.ok(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')!.description.includes('引擎：检测失败'));
  assert.ok(!f.ui.logs.some(text => /probe|探测|检测/.test(text)));
});

test('diagnostics do not wait for pending discovery or update a closed session', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const pending = Promise.withResolvers<InstalledHarnessInfo[]>();
  let discoveries = 0;
  f.deps.createAgent = () => ({
    start() {}, async close() {},
    installedHarnesses() { discoveries++; return pending.promise; },
  });
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.ok(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')!.description.includes('引擎：尚未检测'));
  const updates = f.ui.infoUpdates.length;
  pending.resolve([{ kind: 'pi', executablePath: process.execPath, version: 'test' }]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(discoveries, 1);
  assert.equal(f.ui.infoUpdates.length, updates);
});

test('late workspace callbacks from an old connection cannot overwrite a restarted Runner', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const callbacks: ((info: AgentInfo) => void)[] = [];
  f.deps.createAgent = (_config, _credential, _log, state, info) => {
    const index = callbacks.push(info) - 1;
    return {
      start() { state('connected'); info({ workspaces: index + 1 }); if (index) callbacks[index - 1]!({ workspaces: 99 }); },
      async close() { info({ workspaces: 98 }); },
    };
  };
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['maxProcesses', 'confirm', 'back'];
  f.ui.answers = ['4'];
  let waits = 0;
  f.ui.onWait = () => assert.equal(f.ui.info.workspaces, ++waits);
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(callbacks.length, 2);
  assert.ok(!f.ui.infoUpdates.some(info => info.workspaces === 98 || info.workspaces === 99));
});

test('canceling login progress from settings returns to settings with no overlapping prompt', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const before = await readFile(path.join(f.stateDir, 'device.json'), 'utf8');
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['login', 'confirm', 'diagnostics', 'back', 'back'];
  f.ui.answers = [f.config.server, 'demo'];
  f.deps.pair = async () => { assert.ok(f.ui.progressOpen); throw new TuiCancelError('cancel'); };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.ok(f.ui.logs.includes('操作已取消。'));
  assert.ok(f.ui.screens.includes('诊断信息'));
  assert.equal(f.ui.screens.filter(title => title === '设置').length, 3);
  assert.deepEqual(f.stats(), { starts: 2, closes: 2 });
  assert.equal(await readFile(path.join(f.stateDir, 'device.json'), 'utf8'), before);
});

test('settings errors return to settings and preserve the selected configuration', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const invalid = path.join(f.directory, 'invalid.json');
  await writeFile(invalid, '{');
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['config', 'back', 'diagnostics', 'back', 'back'];
  f.ui.answers = [invalid];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.ok(f.ui.screens.includes('操作未完成'));
  assert.ok(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')!.description.includes(`配置：${f.filename}`));
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
});

test('every settings form and confirmation can return without changing local data', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await f.login();
  const before = await readFile(f.filename, 'utf8');
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = [
    'name', 'maxProcesses', 'maxOutputBytes', 'maxJobHistory', 'assist', 'login', 'config',
    'logout', 'back', 'service-install', 'back', 'service-uninstall', 'back', 'diagnostics', undefined, 'back',
  ];
  f.ui.answers = Array(7).fill(undefined);
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.deepEqual(f.ui.selections, []);
  assert.deepEqual(f.ui.answers, []);
  assert.equal(await readFile(f.filename, 'utf8'), before);
  assert.ok(await readFile(path.join(f.stateDir, 'device.json')));
  assert.deepEqual(f.stats(), { starts: 1, closes: 1 });
});

test('late pairing updates cannot replace the next dialog after login progress closes', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  f.ui.actions = ['login', 'settings', 'quit'];
  f.ui.answers = [f.config.server, 'demo'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  const pairDevice = f.deps.pair!;
  f.deps.pair = async (...args) => {
    const credential = await pairDevice(...args);
    f.ui.onWait = () => args[3]?.onPairing?.({ verificationUrl: f.config.server, code: 'late', expires: Date.now() + 60000 });
    return credential;
  };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(f.ui.screens.filter(title => title === '等待浏览器批准').length, 1);
  assert.ok(f.ui.screens.includes('诊断信息'));
});

test('exiting login progress closes the app without opening another prompt', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  f.ui.actions = ['settings']; f.ui.selections = ['login'];
  f.ui.answers = [f.config.server, 'demo'];
  f.deps.pair = async () => { throw new TuiExitError('exit'); };
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.equal(f.ui.screens.at(-1), '登录设备');
  assert.ok(f.ui.stopped);
  assert.ok(!f.ui.progressOpen);
});

test('workspace count derives distinct IDs from the effective policy and tolerates malformed payloads', () => {
  for (const policy of [undefined, null, [], 'bad', {}, { projects: null }, { projects: {} }, { projects: 'bad' }, { projects: [null, {}, { id: 1 }] }, { expiresAt: 50, fallbackProjects: [{ id: 'a' }] }]) {
    assert.equal(countAuthorizedWorkspaces(policy, 100), 0);
  }
  assert.equal(countAuthorizedWorkspaces({ projects: [] }, 100), 0);
  assert.equal(countAuthorizedWorkspaces({ projects: [{ id: 'a' }, { id: 'b' }] }, 100), 2);
  assert.equal(countAuthorizedWorkspaces({ projects: [{ id: 'a' }, { id: 'a' }, { id: 'b' }] }, 100), 2);
  assert.equal(countAuthorizedWorkspaces({ projects: [{ id: 'a' }], expiresAt: 50, fallbackProjects: [] }, 100), 0);
  assert.equal(countAuthorizedWorkspaces({ projects: [{ id: 'a' }, { id: 'b' }], expiresAt: 50, fallbackProjects: [{ id: 'b' }] }, 100), 1);
  assert.equal(countAuthorizedWorkspaces({ projects: [{ id: 'a' }], expiresAt: 150, fallbackProjects: [] }, 100), 1);
});

test('Agent discovery shares one promise and retries after a failed attempt', async t => {
  const f = await fixture();
  const installed: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  const agent = new Agent(f.config, { server: f.config.server, deviceId: randomUUID(), token: 'test' }, () => {}, undefined, undefined, { harnesses: installed });
  t.after(async () => { await agent.close(); await f.cleanup(); });
  let attempts = 0;
  const discovery = t.mock.method(agent['harness'], 'installed', async () => {
    if (++attempts === 1) throw new Error('temporary discovery failure');
    return installed;
  });
  const first = agent.installedHarnesses();
  assert.equal(agent.installedHarnesses(), first);
  await assert.rejects(first, /temporary discovery failure/);
  const second = agent.installedHarnesses();
  assert.notEqual(second, first);
  assert.deepEqual(await second, installed);
  assert.equal(agent.installedHarnesses(), second);
  agent['sendHarnessHello']();
  assert.equal(discovery.mock.callCount(), 2);
});

test('workspace expiration reports the applied fallback even when its timer precedes the wall-clock deadline', async t => {
  const f = await fixture(), projects = structuredClone(f.config.projects);
  const info: AgentInfo[] = [];
  const agent = new Agent(f.config, { server: f.config.server, deviceId: randomUUID(), token: 'test' }, () => {}, undefined, undefined, { harnesses: [] }, update => info.push(update));
  t.after(async () => { await agent.close(); t.mock.timers.reset(); await f.cleanup(); });
  // Advance elapsed timers independently from Date.now(), as at a timer/clock boundary.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const expiresAt = now + 100;
  agent['applyPermissions']({ revision: 1, projects: [...projects, { ...projects[0]!, id: 'temporary', root: f.outside }], expiresAt, fallbackProjects: projects });
  await agent['permissions']['queue'];
  assert.deepEqual(info, [{ workspaces: 2 }]);
  now = expiresAt - 1;
  t.mock.timers.tick(100);
  await agent['permissions']['queue'];
  assert.deepEqual(f.config.projects.map(project => project.id), ['workspace']);
  assert.equal(agent.tools.policy.expiresAt, undefined);
  assert.deepEqual(info, [{ workspaces: 2 }, { workspaces: 1 }], 'the count must describe the fallback already applied by expiration');
  now = expiresAt;
  t.mock.timers.tick(1);
  await agent['permissions']['queue'];
  assert.deepEqual(info, [{ workspaces: 2 }, { workspaces: 1 }], 'no later callback is needed to correct the workspace count');
});

for (const turnSettings of [false, true]) test(`welcome, permission updates and expiration share hello discovery ${turnSettings ? 'with' : 'without'} negotiated turn settings`, async t => {
  const f = await fixture(), deviceId = randomUUID();
  const projects = structuredClone(f.config.projects);
  const installed: InstalledHarnessInfo[] = [{ kind: 'codex', executablePath: process.execPath, version: 'test' }];
  const info: AgentInfo[] = [];
  const agent = new Agent(f.config, { server: f.config.server, deviceId, token: 'test' }, () => {}, undefined, undefined, { harnesses: installed }, update => info.push(update));
  t.after(async () => { await agent.close(); await f.cleanup(); });
  const discovered = t.mock.method(agent['harness'], 'installed');
  const catalog = t.mock.method(agent['harness'], 'listModels');
  assert.deepEqual(await agent.installedHarnesses(), installed);
  // Keep the frame handler and permission application real, without opening a network connection.
  const request = Object.assign(new EventEmitter(), { end() {} });
  t.mock.method(http, 'request', () => request as http.ClientRequest);
  agent.start();
  const socket = agent['socket']!;
  Object.defineProperty(socket, 'readyState', { value: WebSocket.OPEN });
  const frames: Record<string, unknown>[] = [];
  t.mock.method(socket, 'send', (data, callback) => {
    frames.push(JSON.parse(String(data)));
    if (typeof callback === 'function') callback();
  });
  const closed = t.mock.method(socket, 'close', () => {});
  t.mock.method(socket, 'terminate', () => {});
  const receive = (frame: unknown) => socket.emit('message', Buffer.from(JSON.stringify(frame)));
  const permissions = (revision: number, selected = projects, expiresAt: number | null = null) => ({ revision, projects: selected, expiresAt, fallbackProjects: projects });
  const pending = Promise.withResolvers<void>();
  const reconcile = t.mock.method(agent.tools.editor, 'reconcileProjects', () => pending.promise);
  assert.deepEqual(info, [], 'no policy means no advertised count');
  receive({ type: 'welcome', protocol: RUNNER_PROTOCOL, deviceId, permissions: permissions(1), authorizations: [], runtimeFeatures: [LOCAL_HARNESS_CAPABILITY, ...(turnSettings ? [LOCAL_HARNESS_TURN_SETTINGS_CAPABILITY] : [])] });
  await waitFor(() => reconcile.mock.callCount() === 1);
  assert.deepEqual(info, [], 'no workspace count is published before permissions finish applying');
  pending.resolve();
  const hello = await waitFor(() => frames.find(frame => frame.type === 'runner.hello'));
  reconcile.mock.restore();
  assert.deepEqual(hello.harnesses, installed);
  assert.deepEqual(hello.workspaces, { workspace: f.root });
  if (turnSettings) {
    assert.deepEqual(hello.models, [{ harness: 'codex', id: 'default', label: 'CLI 默认' }]);
    assert.equal(catalog.mock.calls[0]?.arguments[1], installed, 'the catalog reuses the discovered engine objects');
  } else {
    assert.ok(!Object.hasOwn(hello, 'models'), 'strict older Servers receive no optional catalog fields');
    assert.equal(catalog.mock.callCount(), 0, 'older Servers never trigger model discovery');
  }
  assert.deepEqual(info, [{ workspaces: 1 }]);
  assert.equal(discovered.mock.callCount(), 1);
  receive({ type: 'permissions', permissions: permissions(2) });
  await waitFor(() => frames.find(frame => frame.type === 'permissions_applied' && frame.revision === 2));
  assert.deepEqual(info, [{ workspaces: 1 }], 'the same authorized set does not duplicate callbacks');
  const twoProjects = [...projects, { ...projects[0]!, id: 'other', root: f.outside }];
  receive({ type: 'permissions', permissions: permissions(3, twoProjects) });
  await waitFor(() => info.at(-1)?.workspaces === 2);
  const renamed = [{ ...twoProjects[0]!, id: 'renamed' }, twoProjects[1]!];
  receive({ type: 'permissions', permissions: permissions(4, renamed) });
  await waitFor(() => info.length === 3);
  assert.deepEqual(info.at(-1), { workspaces: 2 }, 'membership changes publish even if the count stays the same');
  receive({ type: 'permissions', permissions: permissions(5, renamed, Date.now() + 100) });
  await waitFor(() => info.at(-1)?.workspaces === 1);
  receive({ type: 'permissions', permissions: permissions(6, []) });
  await waitFor(() => info.at(-1)?.workspaces === 0);
  const expected = [{ workspaces: 1 }, { workspaces: 2 }, { workspaces: 2 }, { workspaces: 1 }, { workspaces: 0 }];
  assert.deepEqual(info, expected);
  const invalid = [{ ...projects[0]!, id: 'rejected', root: path.join(f.directory, 'missing') }];
  receive({ type: 'permissions', permissions: permissions(7, invalid) });
  const rejected = await waitFor(() => frames.find(frame => frame.type === 'permissions_applied' && frame.revision === 7));
  assert.ok(rejected.error);
  assert.deepEqual(info, expected, 'rejected permissions cannot advertise an unusable workspace');
  assert.equal(discovered.mock.callCount(), 1, 'negotiated catalog queries never re-enter installed()');
  if (!turnSettings) assert.equal(catalog.mock.callCount(), 0);
  assert.equal(closed.mock.callCount(), 0, 'all test frames are accepted');
});
