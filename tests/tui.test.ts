import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RunnerTui, colorEnabled, displayWidth, renderLogo, renderRunnerCard, renderRunnerScreen, renderStatus, stripAnsi, truecolorEnabled, truncate, tuiEnabled, type TuiDialog, type TuiHitRegion } from '../src/runner/tui.js';
import { VERSION } from '../src/shared/protocol.js';

const info = {
  version: VERSION,
  node: 'v24.14.0',
  platform: 'win32',
  arch: 'x64',
  device: 'DESKTOP-1',
  server: 'http://localhost:3210',
  config: '~/.homeagent/runner.json',
};

test('runner startup card centers the brand mark and reports runtime details', () => {
  const lines = renderRunnerCard(info, { columns: 80, color: false });
  assert.equal(lines.length, 18);
  assert.equal(new Set(lines.map(displayWidth)).size, 1);
  const text = lines.join('\n');
  for (const value of ['HomeAgent Runner', `v${VERSION}`, 'DESKTOP-1', 'http://localhost:3210', '~/.homeagent/runner.json', 'v24.14.0 · win32/x64']) {
    assert.ok(text.includes(value), `card should include ${value}`);
  }
  assert.ok(!text.includes('\x1b'));
  assert.ok(text.includes('│'));
});

test('colored card renders the detailed brand mark without changing its width', () => {
  const plain = renderRunnerCard(info, { columns: 80, color: false });
  const colored = renderRunnerCard(info, { columns: 80, color: true });
  assert.deepEqual(colored.map(displayWidth), plain.map(displayWidth));
  const text = colored.join('\n');
  assert.ok(text.includes('\x1b[38;2;7;85;255m'));
  assert.ok(text.includes('\x1b[38;2;255;101;62m'));
  assert.ok(/[▘▝▀▖▌▞▛▗▚▐▜▄▙▟█]/.test(text));
  assert.ok(text.includes('╭'));

});

test('narrow terminals fall back to a compact card that never wraps', () => {
  const lines = renderRunnerCard(info, { columns: 36, color: false });
  assert.ok(lines.every(line => displayWidth(line) <= 36));
  assert.ok(!lines.join('\n').includes('▀'));
  assert.ok(lines.join('\n').includes(`v${VERSION}`));
});

test('the icon preserves its cell bounds at both detail levels', () => {
  const logo = renderLogo(true);
  assert.equal(logo.length, 16);
  assert.ok(logo.every(line => displayWidth(line) === 32));
  assert.equal(renderLogo(false).length, 16);
  assert.equal(renderLogo(true, 40).length, 20);
  assert.ok(renderLogo(true, 40).every(line => displayWidth(line) === 40));
});

test('display widths count East Asian characters and ignore ANSI escapes', () => {
  assert.equal(displayWidth('设备'), 4);
  assert.equal(displayWidth('\x1b[31mred\x1b[0m'), 3);
  assert.equal(displayWidth('Node v24'), 8);
  assert.equal(truncate('abcdefgh', 5), 'abcd…');
  assert.equal(truncate('中文测试', 5), '中文…');
  assert.equal(truncate('abc', 5), 'abc');
});

test('status lines describe the connection lifecycle', () => {
  assert.ok(renderStatus('connecting', undefined, false, 0).includes('正在连接'));
  assert.ok(renderStatus('connected', 'device-1', false).includes('已连接 · device-1'));
  assert.ok(renderStatus('reconnecting', '5s', false, 0).includes('5s 后重试'));
  assert.equal(renderStatus('stopped', undefined, false), '■ 已停止');
  assert.ok(renderStatus('connected', 'device-1', true).includes('\x1b['));
});

test('TUI activation respects TTY, CI and NO_COLOR configuration', () => {
  assert.equal(tuiEnabled({ isTTY: false }, {}), false);
  assert.equal(tuiEnabled({ isTTY: true }, {}), true);
  assert.equal(tuiEnabled({ isTTY: true }, { HOMEAGENT_TUI: '0' }), false);
  assert.equal(tuiEnabled({ isTTY: false }, { HOMEAGENT_TUI: '1' }), false);
  assert.equal(tuiEnabled({ isTTY: true }, { CI: 'true' }), false);
  assert.equal(colorEnabled({}), true);
  assert.equal(colorEnabled({ NO_COLOR: '' }), false);
  assert.equal(colorEnabled({ FORCE_COLOR: '0' }), false);
  assert.equal(colorEnabled({ TERM: 'dumb' }), false);
  assert.equal(truecolorEnabled({}, { COLORTERM: 'truecolor' }), true);
  assert.equal(truecolorEnabled({}, { NO_COLOR: '' }), false);
  assert.equal(truecolorEnabled({ getColorDepth: () => 8 }, {}), false);
  assert.equal(truecolorEnabled({ getColorDepth: () => 24 }, {}), true);
});

test('interactive renderer enters the alternate screen and restores the terminal on exit', () => {
  const chunks: string[] = [];
  const stream = { write: (chunk: string) => { chunks.push(chunk); return true; }, columns: 80, isTTY: true };
  const tui = new RunnerTui(info, { stream, color: false });
  tui.start();
  tui.setState('connected', 'device-1');
  tui.log('Runner connected');
  tui.stop();
  const output = chunks.join('');
  assert.ok(output.includes('HomeAgent Runner'));
  assert.ok(output.includes('已连接 · device-1'));
  assert.ok(output.includes('Runner connected'));
  assert.ok(output.includes('已停止'));
  assert.ok(output.includes('\x1b[?25l') && output.includes('\x1b[?25h'));
  assert.ok(output.includes('\x1b[2K'));
  assert.ok(output.startsWith('\x1b[?1049h'));
  assert.ok(output.endsWith('\x1b[?1049l\x1b[?25h'));
  assert.ok(output.includes('\x1b[24;1H'), 'last terminal row holds the controls');
  assert.ok(!output.includes('\n'), 'redraws must not scroll the viewport');
});


test('cards fit tiny terminals, custom widths and untrusted device names', () => {
  for (const columns of [1, 8, 20, 24, 31, 36, 60, 80, 120]) {
    const lines = renderRunnerCard({ ...info, device: '开发👩‍💻e\u0301\n\x1b[2J\x1b]0;injected\x07' }, { columns, color: false });
    assert.ok(lines.every(line => displayWidth(line) < columns || columns === 1 && !line));
    assert.ok(lines.every(line => !/[\n\r\x1b\x07]/.test(line)));
    assert.ok(!lines.join('').includes('injected'));
  }
  const lines = renderRunnerCard(info, { columns: 120, width: 60, color: false });
  assert.equal(new Set(lines.map(displayWidth)).size, 1);
  assert.equal(displayWidth(lines[0]!.trimStart()), 60);
  assert.equal(displayWidth('e\u0301👩‍💻🇨🇳'), 5);
  assert.equal(truncate('abc', 0), '');
});

test('resize redraws the viewport and agent stop removes listeners and restores the shell', () => {
  const chunks: string[] = [];
  const stream = Object.assign(new EventEmitter(), {
    write: (chunk: string) => { chunks.push(chunk); return true; }, columns: 80, rows: 24, isTTY: true,
  });
  const tui = new RunnerTui(info, { stream, color: false });
  tui.start();
  stream.columns = 20;
  stream.rows = 12;
  const beforeResize = chunks.length;
  stream.emit('resize');
  assert.equal(chunks.length, beforeResize + 1);
  tui.setState('connected', '设备'.repeat(100));
  assert.ok(chunks.at(-1)!.includes('\x1b[12;1H'));
  assert.ok(!chunks.at(-1)!.includes('\n'));
  tui.setState('stopped');
  assert.ok(chunks.join('').endsWith('\x1b[?1049l\x1b[?25h'));
  assert.equal(stream.listenerCount('resize'), 0);
  const count = chunks.length;
  tui.stop();
  assert.equal(chunks.length, count);
});

test('full-screen layout fits small windows and sanitizes configuration, state and log text', () => {
  const untrusted = '开发👩‍💻e\u0301\n\x1b[2J\x1b]0;injected\x07';
  for (const [columns, rows] of [[1, 1], [8, 4], [20, 12], [80, 24], [122, 30], [120, 40]]) {
    for (const color of [false, true]) {
      const lines = renderRunnerScreen(
        { ...info, device: untrusted }, 'connected', untrusted, ['hello', untrusted],
        { columns, rows, color },
      );
      assert.equal(lines.length, rows);
      assert.ok(lines.every(line => displayWidth(line) < columns));
      assert.ok(lines.every(line => !/[\r\n\x07]/.test(line)));
      assert.ok(!lines.join('').includes('injected'));
      if (rows >= 8) assert.ok(lines.at(-1)!.includes('Ctrl+C'));
    }
  }
});

test('full-screen layout shows the detailed mark and recent activity in a desktop viewport', () => {
  const lines = renderRunnerScreen(info, 'connected', 'device-1', ['Runner connected', 'workspace: E:/Projects/demo'], {
    columns: 122, rows: 30, color: false,
  });
  const text = lines.join('\n');
  assert.equal(lines.length, 30);
  assert.ok(/[▘▝▀▖▌▞▛▗▚▐▜▄▙▟█]/.test(text));
  for (const value of ['HomeAgent Runner', `v${VERSION}`, 'DESKTOP-1', 'http://localhost:3210', '最近活动', 'workspace: E:/Projects/demo']) {
    assert.ok(text.includes(value), `screen should include ${value}`);
  }
  assert.ok(lines.at(-2)!.includes('已连接'));
});

test('reconnect countdown decreases as time advances', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const chunks: string[] = [];
  const tui = new RunnerTui(info, { stream: { write: chunk => chunks.push(chunk), columns: 80 }, color: false });
  t.after(() => tui.stop());
  tui.start();
  tui.setState('reconnecting', '5s');
  t.mock.timers.tick(2100);
  assert.ok(chunks.at(-1)!.includes('3s 后重试'));
});

test('engine and scope summaries appear only when supplied in both screen layouts and startup cards', () => {
  const summary = '引擎  claude · codex · pi  范围 3 个';
  for (const [columns, rows] of [[60, 20], [80, 24], [122, 30]]) {
    for (const state of ['connected', 'unpaired'] as const) {
      const options = { columns, rows, color: false };
      const plain = renderRunnerScreen(info, state, undefined, [], options);
      assert.ok(!plain.join('\n').includes('引擎'));
      assert.deepEqual(renderRunnerScreen({ ...info, harnesses: undefined, workspaces: undefined }, state, undefined, [], options), plain);
      const lines = renderRunnerScreen({ ...info, harnesses: ['claude', 'codex', 'pi'], workspaces: 3 }, state, undefined, [], options);
      assert.ok(lines.some(line => line.includes(summary)), `summary should fit ${columns}×${rows}, ${state}`);
      assert.equal(lines.length, plain.length);
      assert.deepEqual(lines.slice(-3), plain.slice(-3), 'adding details must preserve the footer');
      const empty = renderRunnerScreen({ ...info, harnesses: [], workspaces: 0 }, state, undefined, [], options);
      assert.ok(empty.join('\n').includes('引擎  —  范围 0 个'));
    }
  }
  for (const columns of [30, 60, 120]) {
    const lines = renderRunnerCard({ ...info, harnesses: ['claude'], workspaces: 2 }, { columns, color: false });
    assert.ok(lines.join('\n').includes('引擎  claude  范围 2 个'));
    assert.ok(lines.every(line => displayWidth(line) < columns));
  }
  assert.ok(renderRunnerScreen({ ...info, workspaces: 1 }, 'connected', undefined, []).join('\n').includes('引擎  —  范围 1 个'));
});

test('engine strings and help content cannot inject terminal controls or overflow the viewport', () => {
  const untrusted = '开发👩‍💻e\u0301\n\x1b[2J\x1b]0;injected\x07';
  for (const color of [false, true]) {
    for (const columns of [1, 8, 30, 80, 122]) {
      const options = { columns, rows: 30, color };
      const screen = renderRunnerScreen({ ...info, harnesses: [untrusted.repeat(10)], workspaces: 4 }, 'connected', undefined, [], options);
      const card = renderRunnerCard({ ...info, harnesses: [untrusted] }, options);
      const help = renderRunnerScreen(info, 'connected', undefined, [], { ...options, dialog: { kind: 'help', title: untrusted, description: [untrusted, '安全内容'] } });
      for (const lines of [screen, card, help]) {
        assert.ok(lines.every(line => displayWidth(line) < columns));
        assert.ok(lines.every(line => !/[\r\n\x07\x1b]/.test(stripAnsi(line))));
        assert.ok(!lines.join('').includes('injected'));
      }
    }
  }
});

test('activity paging changes only its fixed panel and clamps to the oldest visible page', () => {
  const logs = Array.from({ length: 200 }, (_, index) => `活动 ${index}`);
  const options = { columns: 80, rows: 24, color: false, interactive: true };
  const tail = renderRunnerScreen(info, 'connected', undefined, logs, options);
  const scrolled = renderRunnerScreen(info, 'connected', undefined, logs, { ...options, activityScroll: 12 });
  const panel = tail.findIndex(line => line.includes('最近活动'));
  assert.ok(panel >= 0);
  assert.ok(!tail.join('\n').includes('行未显示'));
  assert.ok(tail.join('\n').includes('· 活动 199'));
  assert.ok(scrolled[panel]?.includes('↑ 12 行未显示'));
  assert.ok(scrolled.join('\n').includes('· 活动 187'));
  assert.deepEqual(scrolled.slice(0, panel), tail.slice(0, panel));
  assert.deepEqual(scrolled.slice(panel + 5), tail.slice(panel + 5));
  const oldest = renderRunnerScreen(info, 'connected', undefined, logs, { ...options, activityScroll: 10000 });
  assert.ok(oldest[panel]?.includes('↑ 196 行未显示'));
  assert.ok(oldest.join('\n').includes('· 活动 0\n'));
  assert.ok(oldest.join('\n').includes('· 活动 3'));
});

test('overview and every dialog preserve footer, complete controls and cell bounds down to one row', () => {
  const choices = Array.from({ length: 50 }, (_, index) => ({ value: String(index), label: `选项 ${index} 中文👩‍💻` }));
  const dialogs: (TuiDialog | undefined)[] = [
    undefined,
    { kind: 'select', title: '选择设置', description: ['说明'.repeat(40)], choices, selected: 49 },
    { kind: 'input', title: '编辑设置', description: ['说明'.repeat(40)], value: '中文👩‍💻'.repeat(40), error: '请输入内容' },
    { kind: 'progress', title: '等待操作', description: Array.from({ length: 50 }, (_, index) => `操作内容 ${index}`), hint: 'o 打开登录页面  ·  Esc 取消' },
    { kind: 'help', title: '快捷键', description: Array.from({ length: 50 }, (_, index) => `帮助内容 ${index}`) },
  ];
  for (const [columns, rows] of [[80, 24], [60, 20], [40, 12], [30, 8], [30, 1], [1, 1]]) {
    for (const color of [false, true]) {
      for (const dialog of dialogs) {
        const hits: TuiHitRegion[] = [];
        const lines = renderRunnerScreen(info, 'connected', undefined, ['活动内容'], {
          columns, rows, color, interactive: true, dialog, hitRegions: hits,
        });
        assert.equal(lines.length, rows);
        assert.ok(lines.every(line => displayWidth(line) < columns), `${columns}×${rows}, ${dialog?.kind ?? 'overview'}`);
        assert.match(stripAnsi(lines.at(-1) ?? '').trim(), /^(?:\[[^\]]+\](?: |$))*$/, 'controls must retain their entire labels');
        assert.ok(hits.every(hit => hit.x >= 1 && hit.x + hit.width - 1 < columns && hit.y >= 1 && hit.y <= rows));
        if (rows >= 8) {
          assert.ok(stripAnsi(lines[rows - 3] ?? '').includes('─'));
          assert.ok(stripAnsi(lines[rows - 2] ?? '').includes('已连接'));
          assert.ok(hits.filter(hit => ['choice', 'input', 'dialog-scroll'].includes(hit.action)).every(hit => hit.y < rows - 3));
          if (dialog?.kind === 'select') assert.ok(lines.join('\n').includes('选项 49'));
        }
      }
    }
  }
});
