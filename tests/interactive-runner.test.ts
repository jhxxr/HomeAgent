import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { VERSION } from '../src/shared/protocol.js';
import { runInteractiveApplication, type InteractiveDependencies } from '../src/runner/interactive.js';
import { saveRunnerSettings } from '../src/runner/config.js';
import { rememberRunnerConfigPath, runnerConfigLocationPath } from '../src/runner/config-location.js';
import { RunnerTui, TuiCancelError, TuiExitError, stripAnsi, type TuiChoice, type RunnerCardInfo, type RunnerState } from '../src/runner/tui.js';
import { fixture } from './helpers.js';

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

test('offline diagnostics show local settings without starting pairing or an Agent', async t => {
  const f = await sessionFixture(); t.after(f.cleanup);
  await saveRunnerSettings(f.filename, { ...f.saved, maxProcesses: 3, maxOutputBytes: 2097152, maxJobHistory: 75 });
  const before = await readdir(f.directory, { recursive: true });
  f.deps.createAgent = () => { throw new Error('must not construct an Agent'); };
  f.deps.pair = async () => { throw new Error('must not pair'); };
  f.ui.actions = ['settings', 'quit'];
  f.ui.selections = ['diagnostics', 'back', 'back'];
  await runInteractiveApplication({ config: f.filename }, f.deps);
  assert.deepEqual(f.ui.dialogs.find(dialog => dialog.title === '诊断信息')?.description, [
    `版本：${VERSION}`, `Node：${process.version}`, `平台：${process.platform}/${process.arch}`,
    `配置：${f.filename}`, `服务：${f.config.server}`, '设备：demo',
    '并发：3', '输出：2 MiB', '历史：75 条',
  ]);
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
