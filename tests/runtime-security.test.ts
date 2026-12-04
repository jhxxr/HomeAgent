import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolPreview, evaluateToolRisk, isScopeRelativePath, stableJson } from '../src/runtime/defer-hook.js';
import { CredentialProxy, isPublicAddress, type PinnedCredentialRequest } from '../src/runtime/credential-proxy.js';
import type { ScopeBinding } from '../src/runtime/types.js';

const scope: ScopeBinding = { scopeKey: 'project:one', deviceId: 'device-one', projectId: 'project-one', enabled: true,
  allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true, createdAt: 1, updatedAt: 1 };
const hash = 'a'.repeat(64);
const risk = (name: string, args: Record<string, unknown> = {}, binding = scope) => evaluateToolRisk(name, args, binding).decision;

test('risk rules enforce exact targets, scope flags, protected paths and unknown operations', () => {
  for (const name of ['read_file', 'read_files', 'git_status', 'git_branches', 'lsp_hover', 'read_process_output']) assert.equal(risk(name), 'allow', name);
  assert.equal(risk('read_file', {}, { ...scope, enabled: false }), 'deny');
  for (const args of [{ deviceId: 'other' }, { projectId: 'other' }, { scopeKey: 'other' }]) assert.equal(risk('read_file', args), 'deny');
  for (const filename of ['../secret', '/etc/passwd', 'C:\\secret', '\\\\server\\share', 'a/../../secret', '.git/config', '.git./config', 'x:stream', 'NUL.txt', 'bad ', '%2e%2e/secret', 'x\0z']) {
    assert.equal(risk('read_file', { path: filename }), 'deny', filename);
    assert.equal(isScopeRelativePath(filename), false, filename);
  }
  assert.equal(risk('edit_files', { changes: [{ operation: 'edit', path: '../bad', expectedSha256: hash }] }), 'deny');
  assert.equal(risk('apply_unified_diff', { expectedSha256: { '../bad': hash } }), 'deny');
  for (const filename of ['.', 'MEMORY.md', 'src/file.ts', 'nested\\file.ts', '.gitignore']) assert.equal(isScopeRelativePath(filename), true, filename);
  assert.equal(risk('write_file', { path: 'x', expectedSha256: hash }, { ...scope, allowWrites: false }), 'deny');
  assert.equal(risk('run_shell', { command: 'echo harmless' }, { ...scope, allowExecution: false }), 'deny');
  assert.equal(risk('git_push', {}, { ...scope, allowGit: false }), 'deny');
  for (const name of ['http_request', 'credential_proxy', 'git_unknown', 'delete_everything']) assert.equal(risk(name), 'deny');
});

test('only explicit SHA-256 fenced edits may run autonomously; mutations and command claims defer', () => {
  for (const name of ['write_file', 'edit_block']) {
    assert.equal(risk(name, { path: 'src/a.ts', expectedSha256: hash }), 'allow');
    assert.equal(risk(name, { path: 'src/a.ts', expectedSha256: 'not-a-hash' }), 'defer');
    assert.equal(risk(name, { path: 'src/a.ts' }), 'defer');
  }
  assert.equal(risk('edit_files', { changes: [{ operation: 'replace', path: 'src/a.ts', expectedSha256: hash, content: 'new' }] }), 'allow');
  for (const operation of ['create', 'delete']) assert.equal(risk('edit_files', { changes: [{ operation, path: 'src/a.ts', expectedSha256: hash }] }), 'defer');
  assert.equal(risk('edit_files', { changes: [] }), 'deny');
  const diff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
  assert.equal(risk('apply_unified_diff', { diff, expectedSha256: { 'src/a.ts': hash } }), 'allow');
  assert.equal(risk('apply_unified_diff', { diff, expectedSha256: {} }), 'defer');
  for (const name of ['git_push', 'git_commit_paths', 'git_switch_branch', 'git_fetch', 'move_file', 'create_directory', 'recover_edit_transaction']) assert.equal(risk(name, { branch: 'main' }), 'defer', name);
  for (const [executable, args] of [['npm', ['test']], ['node', ['--test']], ['git', ['status']], ['pwsh', ['-Command', 'Get-Content x']], ['rm', ['-rf', '.']]]) {
    assert.equal(risk('run_command', { executable, args, isolated: true, worktree: true, trusted: true }), 'defer', String(executable));
  }
  for (const command of ['git push origin main', 'npm install', 'Remove-Item -Recurse .', 'systemctl restart app']) assert.equal(risk('run_shell', { command }), 'defer');
});

test('approval preview preserves command, exact tool identity, scope revision and expected hashes', () => {
  const call = { id: 'exact-call', name: 'run_command', args: { executable: 'git', args: ['push', 'origin', 'main'], expectedHead: 'b'.repeat(40), expectedSha256: { 'file.ts': hash } } };
  const preview = buildToolPreview(scope, call, 'Git write');
  assert.equal(preview.toolUseId, call.id);
  assert.deepEqual(preview.command, { executable: 'git', args: ['push', 'origin', 'main'], cwd: '.' });
  assert.deepEqual(preview.expectedFingerprints, { expectedHead: call.args.expectedHead, expectedSha256: call.args.expectedSha256 });
  assert.equal((preview.scopeSnapshot as Record<string, unknown>).updatedAt, 1);
  call.args.args.push('--force');
  assert.notDeepEqual(preview.arguments, call.args);
  assert.equal(stableJson({ b: 2, a: { d: 4, c: 3 } }), stableJson({ a: { c: 3, d: 4 }, b: 2 }));
});

test('credential proxy injects only fixed headers at pinned public addresses and redacts all model-visible data', async () => {
  const secret = 'sensitive-test-token-731';
  let dispatched: PinnedCredentialRequest | undefined;
  const proxy = new CredentialProxy({ routes: [{ host: 'api.example.com', headers: { Authorization: `Bearer ${secret}` }, pathPrefixes: ['/v1/repos'] }],
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async request => {
      dispatched = request;
      return { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': secret, etag: secret },
        body: JSON.stringify({ echo: secret, nested: [secret, { access_token: 'new-upstream-secret' }], encoded: Buffer.from(secret).toString('base64'),
          escaped: secret.split('').map(char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('') }).replace(/\\\\u/g, '\\u') };
    } });
  const response = await proxy.request({ url: 'https://api.example.com/v1/repos/one', headers: { Accept: 'application/json' } });
  assert.equal(JSON.stringify(proxy), '{}');
  assert.deepEqual({ ...proxy }, {});
  assert.equal(dispatched?.headers.Authorization, `Bearer ${secret}`);
  assert.equal(dispatched?.headers.accept, 'application/json');
  assert.equal(dispatched?.address, '93.184.216.34');
  assert.equal(dispatched?.url.hostname, 'api.example.com');
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.headers.etag, '[REDACTED]');
  assert.ok(!JSON.stringify(response).includes(secret));
  assert.ok(!JSON.stringify(response).includes('new-upstream-secret'));
  assert.ok(!response.body.includes(Buffer.from(secret).toString('base64')));
  assert.equal(JSON.parse(response.body).escaped, '[REDACTED]');
});

test('credential proxy denies host confusion, URL exfiltration, auth overrides, private DNS, redirects and leaking errors', async () => {
  let sends = 0;
  const proxy = new CredentialProxy({ routes: [{ host: 'api.example.com', headers: { 'X-Api-Key': 'private-credential' }, allowedRequestHeaders: ['accept', 'authorization', 'x-api-key', 'host'] }],
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => { sends++; return { status: 200, headers: {}, body: 'ok' }; } });
  for (const url of ['http://api.example.com/', 'https://api.example.com:444/', 'https://user:pass@api.example.com/', 'https://api.example.com/?secret=abc',
    'https://api.example.com/#secret', 'https://api.example.com.evil.invalid/', 'https://api.example.com./', 'https://127.0.0.1/',
    'https://api.example.com/path%2f..%2fsecret']) await assert.rejects(proxy.request({ url }), undefined, url);
  for (const name of ['Authorization', 'X-Api-Key', 'Host', 'Cookie', 'Proxy-Authorization']) await assert.rejects(proxy.request({ url: 'https://api.example.com/', headers: { [name]: 'attacker-value' } }));
  await assert.rejects(proxy.request({ url: 'https://api.example.com/', method: 'POST' }));
  assert.equal(sends, 0);
  for (const address of ['127.0.0.1', '10.0.0.2', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2002:7f00:1::']) {
    const privateProxy = new CredentialProxy({ routes: [{ host: 'api.example.com', headers: {} }], lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }], transport: async () => { sends++; throw new Error('Must not dispatch'); } });
    await assert.rejects(privateProxy.request({ url: 'https://api.example.com/' }), /private|special/);
  }
  assert.equal(sends, 0);
  for (const mode of ['redirect', 'error']) {
    const failing = new CredentialProxy({ routes: [{ host: 'api.example.com', headers: { Authorization: 'Bearer never-leak-this' } }],
      lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async () => {
        if (mode === 'error') throw new Error('network trace includes never-leak-this');
        return { status: 302, headers: { location: 'https://evil.invalid/' }, body: '' };
      } });
    await assert.rejects(failing.request({ url: 'https://api.example.com/' }), error => error instanceof Error && !error.message.includes('never-leak-this') && /redirect|failed/.test(error.message));
  }
});

test('credential proxy rejects mixed private/public DNS, invalid routes, response overflow and sensitive JSON fields', async () => {
  for (const host of ['*.example.com', 'https://api.example.com', 'localhost', '127.0.0.1', 'api.internal', 'api.example.com:443']) assert.throws(() => new CredentialProxy({ routes: [{ host, headers: {} }] }));
  assert.throws(() => new CredentialProxy({ routes: [{ host: 'api.example.com', headers: { Host: 'evil.invalid' } }] }));
  const route = { host: 'api.example.com', headers: { Authorization: `Basic ${Buffer.from('user:secret-password').toString('base64')}` } };
  const mixed = new CredentialProxy({ routes: [route], lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.1.1.1', family: 4 }], transport: async () => { throw new Error('Should never dispatch'); } });
  await assert.rejects(mixed.request({ url: 'https://api.example.com/' }), /private/);
  const proxy = new CredentialProxy({ routes: [route], lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async () => ({ status: 200, headers: {}, body: '{"echo":"secret-password","password":"other-value"}' }) });
  assert.equal((await proxy.request({ url: 'https://api.example.com/' })).body, '{"echo":"[REDACTED]","password":"[REDACTED]"}');
  const overflow = new CredentialProxy({ routes: [route], maxResponseBytes: 10, lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async () => ({ status: 200, headers: {}, body: 'x'.repeat(11) }) });
  await assert.rejects(overflow.request({ url: 'https://api.example.com/' }), /limit/);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicAddress('2001:4860:4860::8888'), true);
  assert.equal(isPublicAddress('2001:db8::1'), false);
  assert.equal(isPublicAddress('2001::1'), false);
  assert.equal(isPublicAddress('192.0.2.1'), false);
  assert.equal(isPublicAddress('not-an-ip'), false);
});
