import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Agent } from '../src/runner/agent.js';
import type { HarnessTurnOptions } from '../src/runner/harnesses/types.js';
import { leadingJsonObject } from '../src/runner/harnesses/types.js';
import { createHomeServer } from '../src/server/app.js';
import { loadRuntimeConfig } from '../src/runtime/config.js';
import { hash, secret, type Device } from '../src/server/store.js';
import type { Work, WorkTask, WorkCreate } from '../src/shared/workspace.js';
import type { InstalledHarnessInfo } from '../src/shared/protocol-v2.js';
import { fixture, freePort, setDeviceProjects, waitFor } from './helpers.js';

export const git = promisify(execFile);
export const integrationTimeoutMs = process.platform === 'win32' ? 900000 : 180000;
export type Turn = (options: HarnessTurnOptions) => Promise<{ vendorSessionId: string; finalText: string; deferred: boolean }>;
export interface WorkContext {
  workId: string; revision: number; taskId: string;
  task: WorkTask & { recheckTargets?: Array<{ id: string; text: string }> }; acceptanceConditions: Work['acceptanceConditions'];
  projectLessons?: Array<{ conditionId: string; kind: string; note: string }>;
}
export function context(options: HarnessTurnOptions): WorkContext | undefined {
  const text = options.prompt.split('Saved authorized work context:\n')[1];
  return text ? leadingJsonObject(text) as WorkContext : undefined;
}
export function report(ctx: WorkContext, filename: string, evidence?: unknown[]) {
  return JSON.stringify({ homeagentWork: { workId: ctx.workId, revision: ctx.revision, taskId: ctx.taskId, status: 'completed', summary: `Verified ${ctx.taskId}`,
    artifacts: [{ path: filename, title: ctx.task.title, mediaType: 'text/plain' }],
    evidence: evidence ?? [{ id: 'file', conditionIds: ctx.task.conditionIds, summary: 'Actual file bytes', path: filename }], questions: [] } });
}
export async function setupWorkspaceRunner(t: TestContext, runTurn: Turn, aliases: Record<string, { executable: string; args: string[] }> = {},
  harnesses: InstalledHarnessInfo[] = [{ kind: 'pi', executablePath: process.execPath, version: 'test' }]) {
  const f = await fixture();
  f.config.projects[0]!.commandAliases = aliases;
  await git('git', ['init', '-b', 'main'], { cwd: f.root, windowsHide: true });
  await writeFile(path.join(f.root, 'seed.txt'), 'initial source\n');
  await writeFile(path.join(f.root, 'verify.mjs'), 'import assert from "node:assert/strict";import {readFileSync as read} from "node:fs";assert.equal(read("c.txt","utf8"),read("a.txt","utf8")+"+"+read("b.txt","utf8"));process.stdout.write("combined A+B passed");');
  // Existing CLI sessions keep three project notes here; declare that reserved
  // local state explicitly so the source fixture still requires an exactly clean checkout.
  await writeFile(path.join(f.root, '.gitignore'), '.homeagent/\n');
  await git('git', ['add', '.gitignore', 'seed.txt', 'verify.mjs'], { cwd: f.root, windowsHide: true });
  await git('git', ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base'], { cwd: f.root, windowsHide: true });
  const originalHead = (await git('git', ['rev-parse', 'HEAD'], { cwd: f.root, windowsHide: true })).stdout.trim();
  const port = await freePort(), base = `http://127.0.0.1:${port}`, db = path.join(f.directory, 'server.sqlite');
  const config = loadRuntimeConfig({ HOMEAGENT_RUNTIME_ENABLED: 'true' }, db);
  config.safeTestAliases = Object.keys(aliases); config.limits.runTimeoutMs = Math.min(900000, integrationTimeoutMs);
  const relay = createHomeServer({ host: '127.0.0.1', port, publicUrl: base, db, password: 'workspace-runner-test-password', sessionSecret: 's'.repeat(64), trustProxyHops: 0, retentionDays: 1, runtime: config }, { approvalHotWaitMs: 5 });
  const deviceId = randomUUID(), token = secret();
  relay.store.put('devices', deviceId, { id: deviceId, name: 'Workspace Runner', tokenHash: hash(token), revoked: false, paused: false, projects: [], platform: process.platform, lastSeen: 0, created: Date.now() });
  setDeviceProjects(relay.store, deviceId, f.config);
  await relay.listen(); f.config.server = base;
  const agent = new Agent(f.config, { server: base, deviceId, token }, () => {}, () => {}, undefined, {
    harnesses, runTurn,
  });
  t.after(async () => { await relay.close(); await agent.close(); await f.cleanup(); });
  agent.start();
  await waitFor(() => relay.store.get<Device>('devices', deviceId)?.permissionAppliedRevision === 0);
  await waitFor(() => relay.hub.localHarnessInfo(deviceId)?.harnesses.includes('pi'));
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'workspace-runner-test-password' }) });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as { csrf: string };
  const headers = { cookie, origin: base, 'content-type': 'application/json', 'x-csrf-token': state.csrf };
  const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const scopeKey = `${deviceId}:workspace`;
  const scope = await post('/api/runtime/scopes', { scopeKey, deviceId, projectId: 'workspace', allowWrites: true, allowExecution: true, allowGit: true, worktreeOnly: true });
  assert.equal(scope.status, 201, await scope.text());
  const create = async (spec: Partial<WorkCreate> & { useProjectLessons?: true } = {}) => {
    const response = await post('/api/workspaces', { scopeKey, requestKey: randomUUID(), title: 'Actual combined delivery', goal: 'Deliver verified source and artifact', plan: 'Independent modules feed integration and final delivery',
      preferences: { allowedHarnesses: ['pi'], preferredHarness: 'pi', maxConcurrentTasks: 2, maxRuns: 20, automation: { allowFileWrites: true, allowDeclaredChecks: true } },
      acceptanceConditions: [{ id: 'combined', text: 'Combined result exists', verification: 'artifact', artifactPath: 'result.txt' }],
      tasks: [{ id: 'A', title: 'Module A', instructions: 'Implement A', conditionIds: ['combined'] }], ...spec });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json() as { work: Work }).work.id;
  };
  const current = (id: string) => relay.runtime.workspaces.store.require(id);
  const wait = async <T>(condition: () => T, stage: string) => {
    try { return await waitFor(() => {
      const stopped = relay.runtime.workspaces.store.list(scopeKey).find(work => work.status === 'stalled' || work.status === 'budget_exhausted');
      assert.ok(!stopped, `${stage}: work stopped unexpectedly: ${JSON.stringify(stopped && { status: stopped.status, tasks: stopped.tasks })}`);
      return condition();
    }, integrationTimeoutMs); }
    catch (cause) {
      const error = new Error(`${stage}: ${JSON.stringify({ events: relay.runtime.store.listEvents(scopeKey).map(({ id, status, error }) => ({ id, status, error })), works: relay.runtime.workspaces.store.list(scopeKey).map(work => ({ status: work.status, tasks: work.tasks, history: work.history.slice(-5) })) })}`, { cause });
      // The default spec reporter holds failures until the whole file settles.
      // Emit this fixture's saved state immediately so a later long case cannot hide it.
      console.error(error);
      throw error;
    }
  };
  return { f, relay, agent, post, scopeKey, create, current, wait, originalHead, read: (cwd: string, name: string) => readFile(path.join(cwd, name), 'utf8') };
}
