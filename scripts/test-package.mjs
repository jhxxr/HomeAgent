import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const metadata = JSON.parse(await readFile(path.join(root, 'release/npm-packages.json'), 'utf8'));
const rootManifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
assert.ok(Array.isArray(metadata.packages) && metadata.packages.length === 2);
assert.equal(metadata.version, rootManifest.version, 'Package metadata must match the current checkout version; run npm run release:npm first');
const serverMetadata = metadata.packages.find(item => item.name === 'homeagent-server');
const runnerMetadata = metadata.packages.find(item => item.name === 'homeagent-runner');
assert.ok(serverMetadata);
assert.ok(runnerMetadata);
assert.equal(serverMetadata.version, rootManifest.version);
assert.equal(runnerMetadata.version, rootManifest.version);
assert.ok(process.env.npm_execpath, 'Run this command with npm run test:package');

for (const info of [serverMetadata, runnerMetadata]) {
  const archive = path.join(root, 'release', info.filename);
  assert.equal(path.basename(info.filename), info.filename);
  assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), info.sha256);
}

const temporary = await mkdtemp(path.join(tmpdir(), 'homeagent-package-test-'));
let server, loginProcess, runner;
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.kill();
  await closed;
}
function packagePath(prefix, info) {
  return path.join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', info.name);
}
function install(info, prefix) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', path.join(root, 'release', info.filename)], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
}
async function verifyShim(prefix, info, command) {
  const packageRoot = packagePath(prefix, info);
  const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, info.name);
  assert.equal(manifest.version, info.version);
  assert.deepEqual(Object.keys(manifest.bin), [command]);
  const shim = path.join(prefix, process.platform === 'win32' ? `${command}.cmd` : `bin/${command}`);
  await access(shim);
  const testEnv = { ...process.env, HOME: path.join(temporary, 'profile'), USERPROFILE: path.join(temporary, 'profile') };
  delete testEnv.HOMEAGENT_SERVER;
  delete testEnv.ALLOWED_ROOTS;
  const run = (args, cwd = temporary, expected = 0) => {
    const result = spawnSync(process.execPath, [path.join(packageRoot, manifest.bin[command]), ...args], { cwd, env: testEnv, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, expected, `${command}: ${result.stderr}`);
    return result.stdout;
  };
  assert.match(run(['--version']), new RegExp(info.version.replace(/\./g, '\\.')));
  assert.match(run(['--help']), /HomeAgent/i);
  const result = process.platform === 'win32'
    ? spawnSync(`"${shim}" --version`, { shell: process.env.ComSpec ?? 'cmd.exe', encoding: 'utf8', windowsHide: true })
    : spawnSync(shim, ['--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${command} shim: ${result.stderr}`);
  assert.ok(result.stdout.includes(info.version), `Invalid ${command} shim output`);
  return { packageRoot, manifest, run };
}

try {
  const serverPrefix = path.join(temporary, 'server-install');
  const runnerPrefix = path.join(temporary, 'runner-install');
  await mkdir(serverPrefix);
  await mkdir(runnerPrefix);
  install(serverMetadata, serverPrefix);
  install(runnerMetadata, runnerPrefix);
  const serverPackage = await verifyShim(serverPrefix, serverMetadata, 'homeagent-server');
  const runnerPackage = await verifyShim(runnerPrefix, runnerMetadata, 'homeagent');
  assert.match(runnerPackage.run(['--help']), /assist \[invitation-link\]/);
  runnerPackage.run(['assist', '--plain'], temporary, 1);
  for (const module of ['assist.js', 'assist-consent.js']) await access(path.join(runnerPackage.packageRoot, 'dist/runner', module));
  for (const module of ['cli-bridge.js', 'watch-probe.js', 'workspace-report.js', 'workspace-automation.js']) await access(path.join(runnerPackage.packageRoot, 'dist/runner', module));
  await access(path.join(runnerPackage.packageRoot, 'dist/runner/harness-runtime.js'));
  for (const helper of ['windows-process-tree.ps1', 'windows-process-tree.cs', 'windows-git-session.cs']) {
    await access(path.join(runnerPackage.packageRoot, 'runtime', helper));
  }
  for (const module of ['claude-adapter.js', 'codex-adapter.js', 'pi-adapter.js', 'pi-permission-extension.js', 'resolve-cli.js', 'harness-process.js', 'ha-local-bridge.js', 'local-ipc.js', 'worktree-manager.js', 'workspace-git.js', 'shared-memory.js', 'local-git.js']) {
    await access(path.join(runnerPackage.packageRoot, 'dist/runner/harnesses', module));
  }
  for (const installed of [runnerPackage, serverPackage]) {
    for (const module of ['protocol-v2.js', 'approval-digest.js', 'delegation.js', 'workspace.js', 'workspace-git.js']) await access(path.join(installed.packageRoot, 'dist/shared', module));
    await access(path.join(installed.packageRoot, 'GLOSSARY.md'));
  }
  for (const module of ['inbox-worker.js', 'approval-gate.js', 'limits.js']) await access(path.join(serverPackage.packageRoot, 'dist/server/runtime', module));
  for (const module of ['assist.js', 'workspaces.js', 'workspace-view.js', 'workspace-execution.js', 'runtime-management-view.js']) await access(path.join(serverPackage.packageRoot, 'dist/server', module));
  for (const installed of [runnerPackage, serverPackage]) await access(path.join(installed.packageRoot, 'dist/shared/assist.js'));
  for (const module of ['config.js', 'credential-proxy.js', 'defer-hook.js', 'llm-driver.js', 'memory-store.js', 'outbox.js', 'scope-worker.js', 'store.js', 'timers.js', 'types.js', 'workspace-store.js']) {
    await access(path.join(serverPackage.packageRoot, 'dist/runtime', module));
  }
  const packagedServerModules = await readdir(path.join(serverPackage.packageRoot, 'dist/server'));
  assert.ok(!packagedServerModules.some(name => /^kanban(?:-routes|-view)?\.js$/.test(name)), 'Stale removed Kanban modules must not ship');
  assert.ok(!packagedServerModules.includes('runtime-view.js'), 'The removed Agent page must not ship');

  const working = path.join(temporary, 'working');
  await mkdir(working);
  const home = path.join(temporary, 'profile');
  const cliEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete cliEnv.HOMEAGENT_SERVER;
  delete cliEnv.ALLOWED_ROOTS;
  const config = path.join(working, 'private/runner.json');
  const project = path.join(working, 'project');
  const state = path.join(working, 'state');
  await mkdir(project);
  await mkdir(path.dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ server: 'http://localhost:3210', stateDir: state }));
  assert.equal(JSON.parse(runnerPackage.run(['check-config', '--config', config])).valid, true);

  serverPackage.run(['init'], working);
  const initialEnv = await readFile(path.join(working, '.env'), 'utf8');
  assert.equal(serverPackage.run(['init'], working, 1), '');
  assert.equal(await readFile(path.join(working, '.env'), 'utf8'), initialEnv, 'Server initialization overwrote an existing file');

  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const env = { ...process.env, PORT: String(port), PUBLIC_URL: `http://localhost:${port}`, HOMEAGENT_DB: path.join(working, 'server.sqlite') };
  delete env.ADMIN_PASSWORD;
  delete env.SESSION_SECRET;
  server = spawn(process.execPath, [path.join(serverPackage.packageRoot, serverPackage.manifest.bin['homeagent-server'])], { cwd: working, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { output = (output + data.toString()).slice(-8192); });
  const origin = `http://localhost:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(server.exitCode, null, `Installed server exited: ${output}`);
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        assert.equal((await response.json()).version, metadata.version);
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.ok(ready, `Installed server failed to start: ${output}`);
  for (const resource of ['/assets/auth.js', '/assets/dashboard.js', '/assets/assist.js', '/assets/console.js', '/assets/console-model.js', '/assets/console.css', '/assets/consent.js', '/assets/permissions.js', '/assets/runtime-management.js', '/assets/runtime-model.js', '/assets/runtime-management.css', '/assets/workspace.js', '/assets/workspace-model.js', '/assets/workspace.css', '/assets/push.js', '/assets/ui.js', '/assets/version.js', '/assets/style.css', '/sw.js', '/manifest.webmanifest']) {
    assert.equal((await fetch(`${origin}${resource}`)).status, 200, `Missing packaged asset: ${resource}`);
  }
  assert.equal((await fetch(`${origin}/assist`)).status, 200);
  assert.equal((await fetch(`${origin}/assist/v2/inspect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', token: 'x'.repeat(43) }) })).status, 410);
  assert.equal((await fetch(`${origin}/mcp`)).status, 401);

  const managedConfig = path.join(working, 'private', 'managed runner.json');
  loginProcess = spawn(process.execPath, [path.join(runnerPackage.packageRoot, runnerPackage.manifest.bin.homeagent), 'login', '--config', managedConfig, '--server', origin, '--name', 'Package managed Runner'], {
    cwd: working, env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let loginOutput = '';
  for (const stream of [loginProcess.stdout, loginProcess.stderr]) stream.on('data', chunk => { loginOutput = (loginOutput + chunk.toString()).slice(-8192); });
  const loginClosed = new Promise(resolve => loginProcess.once('close', resolve));
  let verifyUrl;
  for (let attempt = 0; attempt < 150; attempt++) {
    assert.equal(loginProcess.exitCode, null, `Installed login exited: ${loginOutput}`);
    verifyUrl = /https?:\/\/[^\s]+\/pair\/verify\?[^\s]+/.exec(loginOutput)?.[0];
    if (verifyUrl) break;
    await delay(100);
  }
  assert.ok(verifyUrl, `Installed login did not produce a verification URL: ${loginOutput}`);
  const password = /^ADMIN_PASSWORD=(.+)$/m.exec(initialEnv)[1].trim();
  const adminLogin = await fetch(origin + '/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password }), redirect: 'manual' });
  assert.equal(adminLogin.status, 302);
  const cookie = adminLogin.headers.getSetCookie()[0].split(';')[0];
  const adminState = await (await fetch(origin + '/api/state', { headers: { cookie } })).json();
  const approvalUrl = new URL(verifyUrl);
  const approved = await fetch(origin + '/pair/verify', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': adminState.csrf },
    body: JSON.stringify({ id: approvalUrl.searchParams.get('id'), token: approvalUrl.searchParams.get('token'), root: project }),
    redirect: 'manual',
  });
  assert.equal(approved.status, 303, await approved.text());
  const loginTimeout = setTimeout(() => loginProcess.kill(), 15000);
  try {
    assert.equal(await loginClosed, 0, `Installed login failed: ${loginOutput}`);
  } finally {
    clearTimeout(loginTimeout);
  }
  assert.equal(Object.hasOwn(JSON.parse(await readFile(managedConfig, 'utf8')), 'projects'), false);
  assert.deepEqual(JSON.parse(await readFile(path.join(home, '.homeagent', 'runner-location.json'), 'utf8')), { config: managedConfig });
  const checked = JSON.parse(runnerPackage.run(['check-config']));
  assert.equal(checked.configFile, managedConfig);
  assert.equal(checked.projectConfiguration, 'server-managed');

  const otherDirectory = path.join(temporary, 'other-directory');
  await mkdir(otherDirectory);
  runner = spawn(process.execPath, [path.join(runnerPackage.packageRoot, runnerPackage.manifest.bin.homeagent), 'run'], { cwd: otherDirectory, env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let runnerOutput = '';
  for (const stream of [runner.stdout, runner.stderr]) stream.on('data', chunk => { runnerOutput = (runnerOutput + chunk.toString()).slice(-8192); });
  let applied = false;
  for (let attempt = 0; attempt < 150; attempt++) {
    assert.equal(runner.exitCode, null, `Installed runner exited: ${runnerOutput}`);
    const stateResponse = await (await fetch(origin + '/api/state', { headers: { cookie } })).json();
    if (stateResponse.devices.some(device => device.online && device.permissionAppliedRevision === 1 && device.projects.some(projectItem => projectItem.id === 'workspace'))) {
      applied = true;
      break;
    }
    await delay(100);
  }
  assert.ok(applied, `Installed runner failed to apply the Server project: ${runnerOutput}`);
  console.log(`Installed ${serverMetadata.name}@${serverMetadata.version} and ${runnerMetadata.name}@${runnerMetadata.version} successfully: separate Server/Runner packages, isolated CLI shims, live Server, Dashboard assets, login, remembered configuration and homeagent run.`);
} finally {
  await stop(runner);
  await stop(loginProcess);
  await stop(server);
  assert.equal(path.dirname(temporary), path.resolve(tmpdir()));
  assert.ok(path.basename(temporary).startsWith('homeagent-package-test-'));
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
