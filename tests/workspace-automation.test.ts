import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { symlink } from 'node:fs/promises';
import { allowWorkspaceAutomation } from '../src/runner/workspace-automation.js';
import { runExecuteSchema } from '../src/shared/protocol-v2.js';
import { Policy } from '../src/runner/policy.js';
import { fixture } from './helpers.js';

test('workspace automation defaults off and admits only explicit, owned, policy-checked write forms', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const sessionId = randomUUID(), project = f.config.projects[0]!;
  const frame = runExecuteSchema.parse({ type: 'run.execute', eventId: randomUUID(), sessionId, scopeKey: 'runner:workspace', projectSlug: project.id, harness: 'pi', useIsolatedWorktree: true, prompt: 'write bounded files', maxTurns: 1,
    principal: { id: 'runtime:workspace', scopes: ['read', 'write', 'execute', 'git'], devices: null, projects: [project.id] },
    work: { workId: randomUUID(), revision: 1, taskId: 'A', ownerSessionId: sessionId, executionId: randomUUID() } });
  const options = { frame, toolName: 'Write', args: { file_path: 'result.txt', content: 'result' }, paths: ['result.txt'], project, policy: new Policy(f.config), authorize: () => {} };
  assert.equal(await allowWorkspaceAutomation(options), false);
  const enabled = { ...frame, work: { ...frame.work!, automation: { allowFileWrites: true, allowDeclaredChecks: false } } };
  assert.equal(await allowWorkspaceAutomation({ ...options, frame: enabled }), true);
  for (const [name, allowed] of [['out/file.txt', true], ['out-old/file.txt', false], ['out/../escape', false], ['result.txt', false]] as const) {
    assert.equal(await allowWorkspaceAutomation({ ...options, frame: { ...enabled, work: { ...enabled.work, writePaths: ['out'] } },
      args: { file_path: name, content: 'x' }, paths: [name] }), allowed, name);
  }
  assert.equal(await allowWorkspaceAutomation({ ...options, frame: enabled, toolName: 'edit', args: { path: 'result.txt', edits: [{ oldText: 'old', newText: 'new' }] } }), true);
  for (const override of [
    { toolName: 'apply_patch', args: { patch: '*** Update File: .env\nsecret' }, paths: [] },
    { toolName: 'apply_patch', args: { path: 'result.txt', patch: '*** Update File: .env\nsecret' } },
    { toolName: 'mystery_edit', args: { path: 'result.txt', content: 'x' } },
    { args: { file_path: 'result.txt', content: 'x', move_path: '.env' } },
    { args: { file_path: 'result.txt', content: 'x', changes: [{ path: '.env' }] } },
    { args: { file_path: 'result.txt', content: 'x', additional_files: [{ filename: '.env' }] } },
    { paths: [] }, { paths: ['result.txt', '.env'] },
    { frame: { ...enabled, sessionId: randomUUID() } }, { frame: { ...enabled, useIsolatedWorktree: false } },
    { frame: { ...enabled, readOnly: true } }, { frame: { ...enabled, access: 'native_full' as const } },
    { frame: { ...enabled, principal: { ...enabled.principal, scopes: ['read'] as const } } },
  ]) assert.equal(await allowWorkspaceAutomation({ ...options, frame: enabled, ...override } as Parameters<typeof allowWorkspaceAutomation>[0]), false, JSON.stringify(override));
  for (const name of ['../escape.txt', '.git/config', '.homeagent/private.json']) assert.equal(await allowWorkspaceAutomation({ ...options, frame: enabled, args: { file_path: name, content: 'x' }, paths: [name] }), false);
  await assert.rejects(allowWorkspaceAutomation({ ...options, frame: enabled, args: { file_path: '.env', content: 'x' }, paths: ['.env'] }), { code: 'denied_path' });
  await assert.rejects(allowWorkspaceAutomation({ ...options, frame: enabled, authorize: () => { throw new Error('revoked'); } }), /revoked/);
  try { await symlink(f.outside, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
  await assert.rejects(allowWorkspaceAutomation({ ...options, frame: enabled, args: { file_path: 'linked/out.txt', content: 'x' }, paths: ['linked/out.txt'] }), /link|junction/i);
});

test('declared-check automation requires explicit opt-in and an exact configured safe alias, never a generic runtime grant', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const sessionId = randomUUID(), project = f.config.projects[0]!;
  project.commandMode = 'unrestricted'; project.commandAliases = { safeCheck: { executable: process.execPath, args: ['check.mjs'] }, anotherAlias: { executable: process.execPath, args: [] } };
  const frame = runExecuteSchema.parse({ type: 'run.execute', eventId: randomUUID(), sessionId, scopeKey: 'runner:workspace', projectSlug: project.id, harness: 'pi', useIsolatedWorktree: true, prompt: 'verify', maxTurns: 1,
    principal: { id: 'runtime:workspace', scopes: ['read', 'write', 'execute', 'git'], devices: null, projects: [project.id], unrestrictedExecution: true },
    work: { workId: randomUUID(), revision: 1, taskId: 'A', ownerSessionId: sessionId, executionId: randomUUID(), automation: { allowFileWrites: false, allowDeclaredChecks: true }, declaredChecks: [{ executable: 'safeCheck', args: ['--case', 'one'] }, { executable: process.execPath, args: ['-e', '0'] }] } });
  const options = { frame, toolName: 'run_command', args: { executable: 'safeCheck', args: ['--case', 'one'], cwd: project.root }, paths: [project.root], project, policy: new Policy(f.config), authorize: () => {} };
  assert.equal(await allowWorkspaceAutomation(options), true);
  for (const args of [{ executable: process.execPath, args: ['-e', '0'], cwd: project.root }, { executable: 'anotherAlias', args: [], cwd: project.root }, { executable: 'safeCheck', args: ['--case', 'two'], cwd: project.root }, { ...options.args, cwd: f.outside }, { ...options.args, environment: 'private' }]) assert.equal(await allowWorkspaceAutomation({ ...options, args }), false);
  assert.equal(await allowWorkspaceAutomation({ ...options, toolName: 'Bash', args: { command: 'safeCheck --case one', cwd: project.root } }), false);
  assert.equal(await allowWorkspaceAutomation({ ...options, frame: { ...frame, work: { ...frame.work!, automation: { allowFileWrites: false, allowDeclaredChecks: false } } } }), false);
});
