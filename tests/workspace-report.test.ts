import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { link, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { approvalDigest } from '../src/shared/approval-digest.js';
import { AppError } from '../src/shared/protocol.js';
import { workFailureFromError } from '../src/shared/workspace-failure.js';
import { artifactPathSchema, workReportProposalSchema } from '../src/shared/workspace.js';
import { runExecuteSchema, type RunExecute } from '../src/shared/protocol-v2.js';
import { collectWorkResult, frozenWorkProposal, parseWorkProposal, type VerificationSource } from '../src/runner/workspace-report.js';
import { Policy } from '../src/runner/policy.js';
import { fingerprintWorkspaceTree, pinWorkspaceBase } from '../src/runner/harnesses/workspace-git.js';
import { fixture } from './helpers.js';

const exec = promisify(execFile);
test('workspace diagnosis uses trusted error codes, never provider-like free text or lookalike objects', () => {
  const message = 'quota 429 connection failed';
  for (const [code, expected] of Object.entries({
    verification_denied: 'permission', workspace_write_scope: 'permission', run_timeout: 'timeout',
    verification_uncertain: 'uncertain', workspace_git_interrupted: 'uncertain', verification_stale: 'stale',
    work_report_invalid: 'invalid_report', work_engine_unavailable: 'engine_unavailable', device_unavailable: 'runner_unavailable',
    device_disconnected: 'interrupted', work_context_limit: 'context_limit', workspace_git_path: 'workspace',
  })) assert.equal(workFailureFromError(new AppError(code, message)), expected);
  assert.equal(workFailureFromError(new Error(message)), undefined);
  assert.equal(workFailureFromError({ code: 'verification_denied', status: 403 }), undefined);
});

async function verificationFixture(run: RunExecute) {
  const f = await fixture(), policy = new Policy(f.config), project = f.config.projects[0]!;
  await exec('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  await writeFile(path.join(f.root, 'source.txt'), 'verified source');
  await exec('git', ['add', 'source.txt'], { cwd: f.root, windowsHide: true });
  await exec('git', ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base'], { cwd: f.root, windowsHide: true });
  const git = { project, policy, authorize: () => {} }, input = await pinWorkspaceBase({ ...git, workId: run.work!.workId, revision: 1 });
  return { ...f, source: { input, fingerprint: () => fingerprintWorkspaceTree({ ...git, input }) } };
}

function frame(): RunExecute {
  return runExecuteSchema.parse({ type: 'run.execute', eventId: randomUUID(), sessionId: randomUUID(), scopeKey: 'runner:workspace', projectSlug: 'workspace', harness: 'codex',
    principal: { id: 'runtime:runner:workspace', scopes: ['read', 'write', 'execute', 'git'], devices: null, projects: ['workspace'] },
    useIsolatedWorktree: true, prompt: 'Report work', maxTurns: 3, work: { workId: randomUUID(), revision: 1, taskId: 'deliver', ownerSessionId: randomUUID(), executionId: randomUUID() } });
}
const proposal = (run: RunExecute, overrides: Record<string, unknown> = {}) => workReportProposalSchema.parse({ workId: run.work!.workId, revision: 1, taskId: 'deliver', status: 'completed', summary: 'Captured result',
  artifacts: [{ path: 'result.html', title: 'Result', mediaType: 'text/html' }], evidence: [{ id: 'artifact', conditionIds: ['visible'], summary: 'Snapshot captured', path: 'result.html' }], ...overrides });

test('artifact proposal boundaries reject traversal, absolute paths, aliases and unstructured success text', () => {
  for (const name of ['../secret', '/etc/passwd', 'C:/secret', 'a\\b', 'a/../b', 'a//b', 'a/.', 'a/b.', 'a/b ', '.env\0', 'a:file']) assert.equal(artifactPathSchema.safeParse(name).success, false, name);
  for (const name of ['artifacts/report.html', '报告/内容.txt', 'result.json']) assert.equal(artifactPathSchema.safeParse(name).success, true, name);
  assert.throws(() => parseWorkProposal('Everything is complete, trust me.'), /structured/);
  assert.throws(() => parseWorkProposal('{"homeagentWork":{"private-field":"secret"}}'), { code: 'work_report_invalid' });
  const run = frame(), expected = proposal(run);
  assert.deepEqual(parseWorkProposal(JSON.stringify({ homeagentWork: expected })), expected);
  assert.deepEqual(parseWorkProposal('```json\n' + JSON.stringify({ homeagentWork: expected }) + '\n```'), expected);
});

test('planning checks path policy before accepting a graph and cannot propose commands, artifacts or mutations', async t => {
  const run = frame(), f = await fixture(); t.after(f.cleanup);
  const project = f.config.projects[0]!;
  project.deniedNames.push('excluded');
  const planner = { ...run, readOnly: true, work: { ...run.work!, taskId: '__plan', planOnly: true as const } };
  const modules = [{ id: 'build', title: 'Build', instructions: 'Prepare result', writePaths: ['src/report.ts'], conditionIds: ['visible'] }];
  const plan = proposal(planner, { taskId: '__plan', modules, evidence: [], artifacts: [] });
  const treeOid = 'a'.repeat(40);
  const source: VerificationSource = {
    input: { treeOid, manifest: { kind: 'base', workId: planner.work.workId, revision: 1 } } as VerificationSource['input'],
    fingerprint: async () => ({ treeOid }),
  };
  const options = { frame: planner, proposal: plan, source, config: f.config, policy: new Policy(f.config), project,
    signal: new AbortController().signal, authorize: () => {}, permission: async () => assert.fail('no planning approvals') };
  assert.deepEqual((await collectWorkResult(options)).result.modules, plan.modules);
  const incremental = { ...planner, work: { ...planner.work, incrementalCandidates: ['build'] } };
  const delta = { ...plan, modules: undefined, affectedTaskIds: ['build'] };
  assert.deepEqual((await collectWorkResult({ ...options, frame: incremental, proposal: delta })).result.affectedTaskIds, ['build']);
  for (const invalid of [{ ...options, proposal: delta }, { ...options, frame: incremental, proposal: { ...delta, affectedTaskIds: ['unknown'] } },
    { ...options, frame: incremental, proposal: { ...plan, affectedTaskIds: ['build'] } }]) {
    await assert.rejects(collectWorkResult(invalid), { code: 'planning_binding' });
  }
  const denied = { ...plan, modules: [{ ...plan.modules![0]!, writePaths: ['excluded/data'] }] };
  await assert.rejects(collectWorkResult({ ...options, proposal: denied }), { code: 'denied_path' });
  await assert.rejects(collectWorkResult({ ...options, source: { ...source, fingerprint: async () => ({ treeOid: 'b'.repeat(40) }) } }), { code: 'planning_mutation' });
  await assert.rejects(collectWorkResult({ ...options, frame: run, proposal: { ...plan, taskId: 'deliver' } }), { code: 'planning_binding' });
  await assert.rejects(collectWorkResult({ ...options, proposal: { ...plan, artifacts: proposal(run).artifacts } }), { code: 'planning_binding' });
  await assert.rejects(collectWorkResult({ ...options, proposal: { ...plan, evidence: [{ id: 'cmd', summary: 'forbidden', conditionIds: [], command: { executable: 'test', args: [] } }] } }), { code: 'planning_binding' });
});

test('Runner snapshots use the local path policy and reject protected names, hardlinks and out-of-root links', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), '<h1>Actual local bytes</h1>');
  await writeFile(path.join(f.root, '.env'), 'private');
  await writeFile(path.join(f.outside, 'secret.txt'), 'outside');
  const options = { frame: run, proposal: proposal(run), source: f.source, config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => 'deny' as const };
  const { result } = await collectWorkResult(options);
  assert.equal(Buffer.from(result.artifacts[0]!.contentBase64, 'base64').toString(), '<h1>Actual local bytes</h1>');
  assert.equal(result.evidence[0]!.sha256, result.artifacts[0]!.sha256);
  const denied = async (name: string) => {
    const next = { ...run, work: { ...run.work!, executionId: randomUUID() } }; return assert.rejects(collectWorkResult({ ...options, frame: next, proposal: proposal(next, { artifacts: [{ path: name, title: name, mediaType: 'text/plain' }], evidence: [] }) }));
  };
  await denied('.env');
  await link(path.join(f.outside, 'secret.txt'), path.join(f.root, 'hardlink.txt')); await denied('hardlink.txt');
  try { await symlink(f.outside, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; return; }
  await denied('linked/secret.txt');
});

test('cold verification resumes frozen proposal and prior observed receipts without another command admission', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), '<h1>First artifact stays readable</h1>');
  const command = (digit: string) => ({ executable: process.execPath, args: ['-e', `require('node:fs').appendFileSync('.homeagent/checks.txt','${digit}');process.stdout.write('check ${digit} passed')`] });
  await mkdir(path.join(f.root, '.homeagent'));
  const report = proposal(run, { evidence: [
    { id: 'one', conditionIds: ['first'], summary: 'First check', command: command('1') },
    { id: 'two', conditionIds: ['second'], summary: 'Second check', command: command('2') },
  ] });
  let permissionCalls = 0;
  const options = { frame: run, proposal: report, source: f.source, config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => ++permissionCalls === 1 ? 'allow' as const : 'defer' as const };
  await assert.rejects(collectWorkResult(options), { code: 'verification_deferred' });
  assert.equal(await readFile(path.join(f.root, '.homeagent/checks.txt'), 'utf8'), '1');
  const pending = { ...command('2'), cwd: f.root };
  const resumed: RunExecute = { ...run, eventId: randomUUID(), oneShotApprovedDigest: { cmdDigest: approvalDigest('run_command', pending, f.root), expiresAt: Date.now() + 60000 } };
  assert.deepEqual(await frozenWorkProposal(f.config, resumed, f.root, f.source), report);
  let resumedCalls = 0;
  const result = await collectWorkResult({ ...options, frame: resumed, permission: async (_name, args) => { resumedCalls++; assert.deepEqual(args, pending); return 'allow'; } });
  assert.equal(resumedCalls, 1); assert.equal(result.result.evidence.length, 2);
  assert.equal(result.result.evidence[0]!.command!.output, 'check 1 passed'); assert.equal(result.result.evidence[1]!.command!.output, 'check 2 passed');
  assert.equal(await readFile(path.join(f.root, '.homeagent/checks.txt'), 'utf8'), '12');
  const replay = await collectWorkResult({ ...options, frame: resumed, permission: async () => { assert.fail('completed verification must use receipts'); } });
  assert.deepEqual(replay, result); assert.equal(await readFile(path.join(f.root, '.homeagent/checks.txt'), 'utf8'), '12');
});

test('a changed artifact, mismatched approval or read-only scope cannot silently resume verification', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), '<p>Before approval</p>');
  const command = { executable: process.execPath, args: ['-e', 'process.exit(0)'] }, report = proposal(run, { evidence: [{ id: 'one', conditionIds: ['check'], summary: 'Check', command }] });
  const options = { frame: run, proposal: report, source: f.source, config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => 'defer' as const };
  await assert.rejects(collectWorkResult(options), { code: 'verification_deferred' });
  await assert.rejects(frozenWorkProposal(f.config, { ...run, oneShotApprovedDigest: { cmdDigest: 'a'.repeat(64), expiresAt: Date.now() + 60000 } }, f.root, f.source), /exact frozen/);
  await writeFile(path.join(f.root, 'result.html'), '<p>Changed after approval</p>');
  await assert.rejects(collectWorkResult({ ...options, permission: async () => { assert.fail('changed artifact must stop before execution'); } }), { code: 'verification_stale' });
  const readonly = { ...run, work: { ...run.work!, executionId: randomUUID() } };
  await assert.rejects(collectWorkResult({ ...options, frame: { ...readonly, readOnly: true }, proposal: proposal(readonly, { evidence: report.evidence }) }), { code: 'verification_forbidden' });
});

test('frozen checks bind non-artifact sources and the complete input manifest', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), 'public result');
  const command = { executable: process.execPath, args: ['-e', 'process.stdout.write("verified")'] };
  const report = proposal(run, { evidence: [{ id: 'check', conditionIds: ['check'], summary: 'Check source', command }] });
  const options = { frame: run, proposal: report, source: f.source, config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => 'defer' as const };
  await assert.rejects(collectWorkResult(options), { code: 'verification_deferred' });
  const resumed = { ...run, oneShotApprovedDigest: { cmdDigest: approvalDigest('run_command', { ...command, cwd: f.root }, f.root), expiresAt: Date.now() + 60000 } };
  const changedInput = { ...resumed, work: { ...resumed.work!, inputs: [f.source.input] } };
  await assert.rejects(frozenWorkProposal(f.config, changedInput, f.root, f.source), { code: 'verification_stale' });
  const changedScope = { ...resumed, work: { ...resumed.work!, writePaths: ['src'] } };
  await assert.rejects(frozenWorkProposal(f.config, changedScope, f.root, f.source), { code: 'verification_stale' });
  await writeFile(path.join(f.root, 'source.txt'), 'modified while a different artifact stayed unchanged');
  await assert.rejects(frozenWorkProposal(f.config, resumed, f.root, f.source), { code: 'verification_stale' });
  await assert.rejects(collectWorkResult({ ...options, frame: resumed, permission: async () => { assert.fail('source changes must stop before permission'); } }), { code: 'verification_stale' });
});

test('final artifact snapshots follow the real check, while a later source mutation preserves receipts and stops reuse', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), 'before generator');
  const generate = { executable: process.execPath, args: ['-e', 'require("node:fs").writeFileSync("result.html","generated and checked");process.stdout.write("ok")'] };
  const options = { frame: run, proposal: proposal(run, { evidence: [{ id: 'generate', conditionIds: ['check'], summary: 'Generated result checked', command: generate }] }), source: f.source,
    config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => 'allow' as const };
  const generated = await collectWorkResult(options);
  assert.equal(Buffer.from(generated.result.artifacts[0]!.contentBase64, 'base64').toString(), 'generated and checked');
  assert.equal(generated.treeOid, (await f.source.fingerprint()).treeOid);
  const next = { ...run, work: { ...run.work!, executionId: randomUUID() } };
  const mutate = { executable: process.execPath, args: ['-e', 'require("node:fs").appendFileSync("source.txt","changed");process.stdout.write("changed")'] };
  const report = proposal(next, { evidence: [{ id: 'before', conditionIds: [], summary: 'Checked original', command: { executable: process.execPath, args: ['-e', 'process.stdout.write("original passed")'] } }, { id: 'mutate', conditionIds: [], summary: 'Changed source', command: mutate }] });
  await assert.rejects(collectWorkResult({ ...options, frame: next, proposal: report }), { code: 'verification_stale' });
  const saved = JSON.parse(await readFile(path.join(f.config.stateDir, 'work-verifications', next.work.executionId, 'checkpoint.json'), 'utf8'));
  assert.equal(saved.evidence.length, 2); assert.equal(saved.evidence[0].command.output, 'original passed');
  await assert.rejects(collectWorkResult({ ...options, frame: next, proposal: report, permission: async () => { assert.fail('an invalidated check cannot execute again'); } }), { code: 'verification_stale' });
  assert.equal(await readFile(path.join(f.root, 'source.txt'), 'utf8'), 'verified sourcechanged');
});

test('an uncertain command admission never executes again even with the same approval', async t => {
  const run = frame(), f = await verificationFixture(run); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'result.html'), 'result');
  const command = { executable: process.execPath, args: ['-e', 'process.stdout.write("once")'] };
  const report = proposal(run, { evidence: [{ id: 'check', conditionIds: [], summary: 'Check once', command }] });
  const options = { frame: run, proposal: report, source: f.source, config: f.config, policy: new Policy(f.config), project: f.config.projects[0]!, signal: new AbortController().signal, authorize: () => {}, permission: async () => 'defer' as const };
  await assert.rejects(collectWorkResult(options), { code: 'verification_deferred' });
  const checkpointPath = path.join(f.config.stateDir, 'work-verifications', run.work!.executionId, 'checkpoint.json');
  const saved = JSON.parse(await readFile(checkpointPath, 'utf8')); saved.pending.phase = 'admitting';
  await writeFile(checkpointPath, JSON.stringify(saved));
  await assert.rejects(collectWorkResult({ ...options, permission: async () => { assert.fail('uncertain admission must not request or execute again'); } }), { code: 'verification_uncertain' });
});

test('captured artifact rejects replacement of the file behind its path before the snapshot is released', async t => {
  const f = await fixture(), run = frame(); t.after(f.cleanup);
  const filename = path.join(f.root, 'result.html'), content = '<p>Same-size artifact bytes</p>';
  await writeFile(filename, content);
  const policy = new Policy(f.config), project = f.config.projects[0]!, originalResolve = policy.resolve.bind(policy);
  let reads = 0;
  t.mock.method(policy, 'resolve', async (...args: Parameters<Policy['resolve']>) => {
    const resolved = await originalResolve(...args);
    if (args[1] === 'result.html' && ++reads === 2) {
      // Replace the pathname after the handle was read. Identical content means a
      // later content/tree fingerprint alone cannot establish handle ownership.
      await rename(filename, path.join(f.root, 'previous.html'));
      await writeFile(filename, content);
    }
    return resolved;
  });
  const treeOid = '1'.repeat(40);
  const source: VerificationSource = {
    input: { ref: `refs/homeagent/workspaces/${run.work!.workId}/r1/base`, commitOid: '2'.repeat(40), treeOid, manifestDigest: '3'.repeat(64),
      manifest: { version: 1, kind: 'base', workId: run.work!.workId, revision: 1, treeOid, base: { commitOid: '4'.repeat(40), treeOid } } },
    fingerprint: async () => ({ treeOid }),
  };
  await assert.rejects(collectWorkResult({ frame: run, proposal: proposal(run), source, config: f.config, policy, project,
    signal: new AbortController().signal, authorize: () => {}, permission: async () => { assert.fail('file capture needs no command'); } }), { code: 'artifact_changed' });
  assert.equal(reads, 2);
  assert.equal(await readFile(filename, 'utf8'), content);
  t.mock.restoreAll();
  const retry = { ...run, work: { ...run.work!, executionId: randomUUID() } };
  const captured = await collectWorkResult({ frame: retry, proposal: proposal(retry), source, config: f.config, policy, project,
    signal: new AbortController().signal, authorize: () => {}, permission: async () => { assert.fail('file capture needs no command'); } });
  assert.equal(Buffer.from(captured.result.artifacts[0]!.contentBase64, 'base64').toString(), content);
});
