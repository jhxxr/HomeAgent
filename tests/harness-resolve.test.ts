import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveInstalledHarness, resolveNpmCmdScript, toSpawnSpec } from '../src/runner/harnesses/resolve-cli.js';

const fixture = fileURLToPath(new URL('./fixtures/harness-cli.mjs', import.meta.url));

async function npmInstallation(body: (suffix: string) => string) {
  const directory = await mkdtemp(join(tmpdir(), 'ha-shim with spaces-'));
  const suffix = 'node_modules\\harness fixture\\cli.mjs';
  const script = join(directory, 'node_modules', 'harness fixture', 'cli.mjs');
  const shim = join(directory, 'codex.cmd');
  await mkdir(dirname(script), { recursive: true });
  await copyFile(fixture, script);
  await writeFile(shim, body(suffix));
  return { directory, script, shim, dispose: () => rm(directory, { recursive: true, force: true }) };
}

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
