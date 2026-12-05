import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveInstalledHarness, resolveNpmCmdScript, toSpawnSpec } from '../src/runner/harnesses/resolve-cli.js';

const fixture = fileURLToPath(new URL('./fixtures/harness-cli.mjs', import.meta.url));

async function npmInstallation(body: (suffix: string) => string, kind: 'codex' | 'pi' = 'codex', suffix = 'node_modules\\harness fixture\\cli.mjs') {
  const directory = await mkdtemp(join(tmpdir(), 'ha-shim with spaces-'));
  const script = join(directory, ...suffix.split('\\'));
  const shim = join(directory, `${kind}.cmd`);
  await mkdir(dirname(script), { recursive: true });
  await copyFile(fixture, script);
  await writeFile(shim, body(suffix));
  return { directory, script, shim, dispose: () => rm(directory, { recursive: true, force: true }) };
}

function npmGlobalShim(suffix: string, pathext: 'inline' | 'branch' = 'inline') {
  return [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
    ...(pathext === 'branch' ? ['  SET PATHEXT=%PATHEXT:;.JS;=;%'] : []), ')', '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${pathext === 'inline' ? 'set PATHEXT=%PATHEXT:;.JS;=;% & ' : ''}"%_prog%"  "%dp0%\\${suffix}" %*`, '',
  ].join('\r\n');
}

for (const kind of ['codex', 'pi'] as const) {
  for (const pathext of ['inline', 'branch'] as const) {
    test(`Windows npm ${kind} ${pathext} PATHEXT shim is discovered on PATH and probed with Node`, async t => {
      const suffix = kind === 'codex' ? 'node_modules\\@openai\\codex\\bin\\codex.js' : 'node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js';
      const state = await npmInstallation(suffix => npmGlobalShim(suffix, pathext), kind, suffix);
      const spawned = t.mock.method(childProcess, 'spawn');
      syncBuiltinESMExports();
      try {
        assert.equal(await resolveNpmCmdScript(state.shim), state.script);
        // Keep discovery inside the fixture; Windows also needs its owned-process supervisor.
        const path = [`"${state.directory}"`, join(state.directory, 'absent')];
        if (process.platform === 'win32') path.push(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0'));
        const info = await resolveInstalledHarness(kind, { platform: 'win32', env: { ...process.env, PATH: path.join(';') } });
        assert.ok(info);
        assert.equal(info.kind, kind);
        assert.equal(info.executablePath, state.shim);
        assert.equal(info.nodeScriptPath, state.script);
        assert.equal(info.version, 'harness-fixture 1.2.3');
        assert.deepEqual(toSpawnSpec(info), { command: process.execPath, prefixArgs: [state.script] });
        assert.equal(spawned.mock.callCount(), 1);
        const [command, args, options] = spawned.mock.calls[0]!.arguments;
        assert.equal(options?.shell, false);
        if (process.platform === 'win32') {
          assert.equal(command, 'powershell.exe');
          assert.equal(args[args.indexOf('-Executable') + 1], process.execPath);
          const encoded = args[args.indexOf('-ArgumentsBase64') + 1]!;
          assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), [state.script, '--version']);
        } else {
          assert.equal(command, process.execPath);
          assert.deepEqual(args, [state.script, '--version']);
        }
      } finally {
        spawned.mock.restore();
        syncBuiltinESMExports();
        await state.dispose();
      }
    });
  }
}

test('Windows npm inline PATHEXT shim accepts mixed case and horizontal whitespace', async () => {
  for (const preamble of [
    'EnDlOcAl\t&\tGoTo\t#_UnDeFiNeD_#\t2>NuL\t||\tTiTlE\t%CoMsPeC%\t&\tSeT\tPaThExT=%pAtHeXt:;.js;=;%\t&\t',
    'endLocal&goto #_undefined_# 2>NUL||title %COMSPEC%&set PATHEXT=%PATHEXT:;.JS;=;%&',
  ]) {
    const state = await npmInstallation(suffix => `\t${preamble}"%_prog%"\t\t"%dp0%\\${suffix}"\t%*\t\r\n`);
    try {
      assert.equal(await resolveNpmCmdScript(state.shim), state.script);
    } finally { await state.dispose(); }
  }
});

for (const variant of ['dp0', 'tilde', 'direct', 'managed-node'] as const) {
  test(`Windows npm ${variant} shim is stripped safely and probed with Node`, async () => {
    const state = await npmInstallation(suffix => variant === 'dp0'
      ? `@ECHO off\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" ( SET "_prog=%dp0%\\node.exe" ) ELSE ( SET "_prog=node" )\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\${suffix}" %*\r\n`
      : variant === 'tilde' ? `@echo off\r\nnode "%~dp0\\${suffix}" %*\r\n`
      : variant === 'managed-node' ? `@echo off\r\nSET "node=node"\r\n"%node%" "%~dp0${suffix}" %*\r\nSET "pi_exit_code=%ERRORLEVEL%"\r\nEXIT /B %pi_exit_code%\r\n`
      : `@"%~dp0node.exe" "%~dp0${suffix}" %*\r\n`);
    try {
      assert.equal(await resolveNpmCmdScript(state.shim), state.script);
      const info = await resolveInstalledHarness('codex', { executablePath: state.shim, platform: 'win32' });
      assert.ok(info);
      assert.equal(info.nodeScriptPath, state.script);
      assert.equal(info.version, 'harness-fixture 1.2.3');
      assert.deepEqual(toSpawnSpec(info), { command: process.execPath, prefixArgs: [state.script] });
    } finally { await state.dispose(); }
  });
}

for (const [name, body, expected] of [
  ['arbitrary SET', (suffix: string) => npmGlobalShim(suffix).replace('set PATHEXT=%PATHEXT:;.JS;=;%', 'set NODE_OPTIONS=--require injected.cjs'), /Unrecognized/],
  ['altered PATHEXT rewrite', (suffix: string) => npmGlobalShim(suffix).replace('%PATHEXT:;.JS;=;%', '%PATHEXT%'), /Unrecognized/],
  ['PATHEXT wildcard lookalike', (suffix: string) => npmGlobalShim(suffix).replace(';.JS;', ';XJS;'), /Unrecognized/],
  ['extra prefix command', (suffix: string) => npmGlobalShim(suffix).replace('& "%_prog%"', '& echo injected & "%_prog%"'), /Unrecognized/],
  ['extra trailing command', (suffix: string) => npmGlobalShim(suffix).replace('%*', '%* & echo injected'), /Unrecognized/],
  ['percent expansion', () => npmGlobalShim('node_modules\\%SECRET%\\cli.mjs'), /Unsafe/],
  ['delayed expansion', () => npmGlobalShim('node_modules\\!dynamic!\\cli.mjs'), /Unsafe/],
  ['absolute target', () => npmGlobalShim('C:\\outside.mjs'), /Unsafe/],
  ['directory traversal', () => npmGlobalShim('..\\outside.mjs'), /escapes its directory/],
  ['ambiguous targets', (suffix: string) => npmGlobalShim(suffix) + npmGlobalShim('node_modules\\other.mjs'), /ambiguous/],
] as const) {
  test(`Windows npm PATHEXT shim rejects ${name}`, async () => {
    const state = await npmInstallation(body);
    try {
      await assert.rejects(resolveNpmCmdScript(state.shim), expected);
      assert.equal(await resolveInstalledHarness('codex', { executablePath: state.shim, platform: 'win32' }), null);
    } finally { await state.dispose(); }
  });
}

test('unsupported batch syntax, extra arguments, expansion and path traversal are rejected', async () => {
  for (const body of [
    '@echo malicious batch\r\n',
    'node "%dp0%\\node_modules\\harness fixture\\cli.mjs" --unsafe %*',
    'node "%dp0%\\..\\outside.mjs" %*',
    'node "%dp0%\\node_modules\\%SECRET%\\cli.mjs" %*',
    'node "%dp0%\\node_modules\\!dynamic!\\cli.mjs" %*',
    'echo "%dp0%\\node_modules\\harness fixture\\cli.mjs"',
    'echo node "%dp0%\\node_modules\\harness fixture\\cli.mjs" %*',
    'rem node "%dp0%\\node_modules\\harness fixture\\cli.mjs" %*',
    ':: node "%dp0%\\node_modules\\harness fixture\\cli.mjs" %*',
    'node\r\n"%dp0%\\node_modules\\harness fixture\\cli.mjs" %*',
    'node "%dp0%\\node_modules\\harness fixture\\cli.mjs"\r\n%*',
  ]) {
    const state = await npmInstallation(() => body);
    try {
      await assert.rejects(resolveNpmCmdScript(state.shim));
      assert.equal(await resolveInstalledHarness('codex', { executablePath: state.shim, platform: 'win32' }), null);
      assert.throws(() => toSpawnSpec({ kind: 'codex', executablePath: state.shim, version: '' }), /resolved JavaScript/);
    } finally { await state.dispose(); }
  }
});

test('ambiguous npm targets and absent JavaScript entries are rejected', async () => {
  const state = await npmInstallation(suffix => `node "%dp0%\\${suffix}" %*\r\nnode "%dp0%\\different.mjs" %*\r\n`);
  try {
    await assert.rejects(resolveNpmCmdScript(state.shim), /ambiguous/);
    await writeFile(state.shim, 'node "%dp0%\\absent.mjs" %*\r\n');
    await assert.rejects(resolveNpmCmdScript(state.shim), /does not exist/);
  } finally { await state.dispose(); }
});

test('PATH discovery handles quoted Windows directories without calling a shell', async () => {
  const state = await npmInstallation(suffix => `node "%~dp0\\${suffix}" %*\r\n`);
  try {
    const info = await resolveInstalledHarness('codex', { platform: 'win32', env: { ...process.env, PATH: `"${state.directory}";${process.env.PATH ?? ''}` } });
    assert.equal(info?.nodeScriptPath, state.script);
    assert.equal(await resolveInstalledHarness('claude', { platform: 'win32', env: { ...process.env, PATH: state.directory } }), null);
  } finally { await state.dispose(); }
});

test('explicit executable and Node entry overrides never invoke a real subscribed CLI', async () => {
  const info = await resolveInstalledHarness('pi', { executablePath: process.execPath, nodeScriptPath: fixture });
  assert.equal(info?.version, 'harness-fixture 1.2.3');
  assert.deepEqual(toSpawnSpec({ kind: 'claude', executablePath: process.execPath, version: 'test' }), { command: process.execPath, prefixArgs: [] });
});

test('version-probe failure, excessive output and deadlines return no installed harness', async () => {
  for (const mode of ['failure', 'oversize', 'hang']) {
    assert.equal(await resolveInstalledHarness('pi', {
      executablePath: process.execPath, nodeScriptPath: fixture, timeoutMs: 2000,
      env: { ...process.env, HA_FIXTURE_VERSION_MODE: mode },
    }), null, mode);
  }
});

test('shell metacharacters in the JavaScript filename remain literal', async () => {
  const state = await npmInstallation(() => '');
  try {
    const unusual = join(state.directory, 'node_modules', 'harness fixture', 'cli & literal.mjs');
    await copyFile(fixture, unusual);
    await writeFile(state.shim, '@node "%dp0%\\node_modules\\harness fixture\\cli & literal.mjs" %*\r\n');
    const info = await resolveInstalledHarness('codex', { executablePath: state.shim, platform: 'win32' });
    assert.equal(info?.nodeScriptPath, unusual);
    assert.equal(info?.version, 'harness-fixture 1.2.3');
    assert.equal((await readFile(state.shim, 'utf8')).includes('& literal'), true);
  } finally { await state.dispose(); }
});
